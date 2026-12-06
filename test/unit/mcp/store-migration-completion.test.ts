import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";
import {
  STORE_FORMAT_MAJOR,
  StoreVersionRefusedError,
  openManagedStore,
  rollbackManagedStore,
  type MigrationStep,
} from "../../../src/mcp/store-migration.js";
import { STORE_MIGRATIONS, openGraftManagedStore } from "../../../src/mcp/store-migrations.js";
import { IDENTITY_VERSION } from "../../../src/mcp/workspace-registry.js";

const any = (_v: unknown): _v is unknown => true;
const IDENTITY = "store/identity.json";
const VERSION = "store/version.json";
const JOURNAL = "store/migration-journal.json";

describe("G8.9 migration completion", () => {
  let root: string;
  let storeRoot: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-mig89-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fresh = (): RecordStore => createRecordStore({ root: storeRoot });
  const seedV1 = async (): Promise<void> => {
    await fresh().write(VERSION, { major: 1, minor: 0 }, { expectedGeneration: 0 });
  };

  /** A store whose writes to one record throw once, simulating a crash at that point. */
  function crashOnce(target: string, when: (data: unknown) => boolean = () => true): RecordStore {
    const inner = fresh();
    let armed = true;
    return {
      ...inner,
      write: async (rel, data, o) => {
        if (rel === target && armed && when(data)) {
          armed = false;
          throw new Error("simulated crash");
        }
        return inner.write(rel, data, o);
      },
    };
  }

  describe("real v1 to v2 migration", () => {
    it("targets the identity version stamping step and the current major", () => {
      expect(STORE_FORMAT_MAJOR).toBe(2);
      expect(STORE_MIGRATIONS.map((s) => [s.from, s.to])).toEqual([[1, 2]]);
    });

    it("migrates a v1 store, stamps the identity version and is a no-op on reopen", async () => {
      await seedV1();
      expect(await openGraftManagedStore(fresh())).toEqual({ status: "migrated", from: 1, major: 2 });
      expect(await fresh().read(IDENTITY, any)).toMatchObject({ status: "ok", data: { identityVersion: IDENTITY_VERSION } });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 2 } });
      const before = await fresh().read(IDENTITY, any);
      expect(await openGraftManagedStore(fresh())).toEqual({ status: "current", major: 2 });
      expect(await fresh().read(IDENTITY, any)).toEqual(before);
    });

    it("stamps a fresh store with the identity record and a v2 marker", async () => {
      expect(await openGraftManagedStore(fresh())).toEqual({ status: "current", major: 2 });
      expect(await fresh().read(IDENTITY, any)).toMatchObject({ data: { identityVersion: IDENTITY_VERSION } });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 2, minor: 0 } });
    });

    it("leaves an identity record that already exists untouched during migration", async () => {
      await seedV1();
      await fresh().write(IDENTITY, { identityVersion: IDENTITY_VERSION }, { expectedGeneration: 0 });
      await openGraftManagedStore(fresh());
      expect(await fresh().read(IDENTITY, any)).toMatchObject({ generation: 1 });
    });

    it("six concurrent openers of a v1 store converge on one stamped v2 store", async () => {
      await seedV1();
      const results = await Promise.all(Array.from({ length: 6 }, () => openGraftManagedStore(fresh())));
      for (const r of results) expect(["migrated", "current"]).toContain(r.status);
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 2 } });
      expect(await fresh().read(IDENTITY, any)).toMatchObject({ data: { identityVersion: IDENTITY_VERSION } });
      expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "committed" } });
    });

    it.each([
      ["before the identity record is written", IDENTITY, undefined],
      ["before the marker moves", VERSION, undefined],
      ["before the journal commits", JOURNAL, (d: unknown) => (d as { phase: string }).phase === "committed"],
    ] as const)("a restarted opener finishes a migration that crashed %s", async (_name, target, when) => {
      await seedV1();
      await expect(
        openManagedStore({ store: crashOnce(target, when), steps: STORE_MIGRATIONS, identityVersion: IDENTITY_VERSION }),
      ).rejects.toThrow("simulated crash");
      const result = await openGraftManagedStore(fresh());
      expect(["migrated", "current"]).toContain(result.status);
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 2 } });
      expect(await fresh().read(IDENTITY, any)).toMatchObject({ data: { identityVersion: IDENTITY_VERSION } });
      expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "committed" } });
    });
  });

  describe("identity version handling", () => {
    const stampedV2 = async (identity: unknown): Promise<void> => {
      await fresh().write(VERSION, { major: 2, minor: 0 }, { expectedGeneration: 0 });
      await fresh().write(IDENTITY, identity, { expectedGeneration: 0 });
    };

    it("refuses an identity version newer than this build and changes nothing", async () => {
      await stampedV2({ identityVersion: IDENTITY_VERSION + 1 });
      const before = await fresh().read(IDENTITY, any);
      await expect(openGraftManagedStore(fresh())).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await fresh().read(IDENTITY, any)).toEqual(before);
    });

    it("refuses a fresh store holding a stray newer identity record without writing the marker", async () => {
      await fresh().write(IDENTITY, { identityVersion: IDENTITY_VERSION + 1 }, { expectedGeneration: 0 });
      await expect(openGraftManagedStore(fresh())).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await fresh().read(VERSION, any)).toEqual({ status: "absent" });
    });

    it("refuses an older identity version rather than rewriting IDs or merging workspaces", async () => {
      await stampedV2({ identityVersion: IDENTITY_VERSION });
      await expect(
        openManagedStore({ store: fresh(), steps: STORE_MIGRATIONS, identityVersion: IDENTITY_VERSION + 1 }),
      ).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await fresh().read(IDENTITY, any)).toMatchObject({ generation: 1, data: { identityVersion: IDENTITY_VERSION } });
    });

    it("refuses a v2 store whose identity record is missing", async () => {
      await fresh().write(VERSION, { major: 2, minor: 0 }, { expectedGeneration: 0 });
      await expect(openGraftManagedStore(fresh())).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await fresh().read(IDENTITY, any)).toEqual({ status: "absent" });
    });

    it.each([
      [{ identityVersion: IDENTITY_VERSION, extra: true }],
      [{ identityVersion: String(IDENTITY_VERSION) }],
      [{ identityVersion: 0 }],
      [{}],
    ])("refuses a malformed identity record %j and keeps it quarantined", async (bad) => {
      await stampedV2(bad);
      await expect(openGraftManagedStore(fresh())).rejects.toBeInstanceOf(StoreVersionRefusedError);
      await expect(openGraftManagedStore(fresh())).rejects.toBeInstanceOf(StoreVersionRefusedError);
    });

    it("refuses to migrate a v1 store over a malformed identity record", async () => {
      await seedV1();
      await fresh().write(IDENTITY, { identityVersion: "x" }, { expectedGeneration: 0 });
      await expect(openGraftManagedStore(fresh())).rejects.toThrow();
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
    });
  });

  describe("rollback and recovery", () => {
    const rolling = (over: Partial<MigrationStep> = {}): MigrationStep => ({
      from: 1,
      to: 2,
      id: "rewrite-a",
      records: ["data/a.json", "data/extra.json"],
      apply: async ({ store }) => {
        const cur = await store.read("data/a.json", any);
        const gen = cur.status === "ok" ? cur.generation : 0;
        if (cur.status === "ok" && (cur.data as { v: string }).v === "new") return;
        await store.write("data/a.json", { v: "new" }, { expectedGeneration: gen });
      },
      ...over,
    });
    const base = async (): Promise<void> => {
      await seedV1();
      await fresh().write("data/a.json", { v: "old" }, { expectedGeneration: 0 });
    };

    it("restores backed-up records, removes records the step created, moves the marker back and journals rolled-back", async () => {
      await base();
      const step = rolling({
        apply: async ({ store }) => {
          await store.write("data/a.json", { v: "new" }, { expectedGeneration: 1 });
          await store.write("data/extra.json", { made: true }, { expectedGeneration: 0 });
        },
      });
      await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 });
      expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "rolled-back", from: 1 });
      expect(await fresh().read("data/a.json", any)).toMatchObject({ status: "ok", data: { v: "old" } });
      expect(await fresh().read("data/extra.json", any)).toEqual({ status: "absent" });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "rolled-back", from: 1, to: 2 } });
    });

    it("rolls back a step that failed part-way (journal begun)", async () => {
      await base();
      const step = rolling({
        apply: async ({ store }) => {
          await store.write("data/a.json", { v: "half" }, { expectedGeneration: 1 });
          throw new Error("boom");
        },
      });
      await expect(openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 })).rejects.toThrow("boom");
      await rollbackManagedStore({ store: fresh(), steps: [step] });
      expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "old" } });
      expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "rolled-back" } });
    });

    it("a second rollback is a safe no-op", async () => {
      await base();
      const step = rolling();
      await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 });
      await rollbackManagedStore({ store: fresh(), steps: [step] });
      const journal = await fresh().read(JOURNAL, any);
      expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "already-rolled-back", from: 1 });
      expect(await fresh().read(JOURNAL, any)).toEqual(journal);
      expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "old" } });
    });

    it("a concurrent opener paused between its marker and journal writes cannot leave the store at the target major", async () => {
      await base();
      const step = rolling();
      await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 });
      const inner = fresh();
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let reached: () => void = () => undefined;
      const atCommit = new Promise<void>((resolve) => { reached = resolve; });
      // The opener stalls after bumping the marker, just before it commits the journal.
      const openerStore: RecordStore = {
        ...inner,
        write: async (rel, data, o) => {
          if (rel === JOURNAL && (data as { phase?: string }).phase === "committed") {
            reached();
            await released;
          }
          return inner.write(rel, data, o);
        },
      };
      let opener: Promise<unknown> | undefined;
      const seam: RecordStore = {
        ...inner,
        write: async (rel, data, o) => {
          const result = await inner.write(rel, data, o);
          if ((rel === VERSION || rel === JOURNAL) && opener === undefined) {
            opener = openManagedStore({ store: openerStore, steps: [step], targetMajor: 2, resumeAfterRollback: true })
              .catch((e: unknown) => e);
            await Promise.race([atCommit, opener]);
          }
          return result;
        },
      };
      const rolled = await rollbackManagedStore({ store: seam, steps: [step] });
      release();
      await opener;
      expect(rolled).toEqual({ status: "rolled-back", from: 1 });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "old" } });
    });

    it("refuses to roll back when there is no journal or the step is unknown", async () => {
      await base();
      await expect(rollbackManagedStore({ store: fresh(), steps: [rolling()] })).rejects.toBeInstanceOf(StoreVersionRefusedError);
      await openManagedStore({ store: fresh(), steps: [rolling()], targetMajor: 2 });
      await expect(
        rollbackManagedStore({ store: fresh(), steps: [rolling({ id: "other" })] }),
      ).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 2 } });
    });

    it("a crash between the rollback's journal and marker writes is refused on open and finished by a retry", async () => {
      await base();
      const step = rolling();
      await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 });
      await expect(
        rollbackManagedStore({ store: crashOnce(VERSION, (d) => (d as { major: number }).major === 1), steps: [step] }),
      ).rejects.toThrow("simulated crash");
      await expect(
        openManagedStore({ store: fresh(), steps: [step], targetMajor: 2, resumeAfterRollback: true }),
      ).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "rolled-back", from: 1 });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "old" } });
    });

    it("a crash before the rollback journal write leaves the step committed and a retry rolls it back", async () => {
      await base();
      const step = rolling();
      await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 });
      await expect(
        rollbackManagedStore({ store: crashOnce(JOURNAL), steps: [step] }),
      ).rejects.toThrow("simulated crash");
      expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "rolled-back", from: 1 });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "old" } });
    });

    it("refuses to migrate forward again after a rollback unless resume is explicit", async () => {
      await base();
      const step = rolling();
      await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 });
      await rollbackManagedStore({ store: fresh(), steps: [step] });
      await expect(openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 })).rejects.toBeInstanceOf(
        StoreVersionRefusedError,
      );
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
      expect(
        await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2, resumeAfterRollback: true }),
      ).toMatchObject({ status: "migrated", major: 2 });
      expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "new" } });
    });

    it("rolls back the real identity stamping step and re-migrates on explicit resume", async () => {
      await seedV1();
      await openGraftManagedStore(fresh());
      await rollbackManagedStore({ store: fresh(), steps: STORE_MIGRATIONS });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read(IDENTITY, any)).toEqual({ status: "absent" });
      await openGraftManagedStore(fresh(), { resumeAfterRollback: true });
      expect(await fresh().read(IDENTITY, any)).toMatchObject({ status: "ok", data: { identityVersion: IDENTITY_VERSION } });
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 2 } });
    });

    it("rollback fences an opener paused inside apply: exactly one of them wins", async () => {
      await base();
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const inApply = new Promise<void>((r) => { entered = r; });
      const step = rolling({
        apply: async ({ store }) => {
          entered();
          await gate;
          await store.write("data/a.json", { v: "new" }, { expectedGeneration: 1 });
        },
      });
      const opener = openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 }).then(
        (r) => ({ ok: true as const, r }),
        (e: unknown) => ({ ok: false as const, e }),
      );
      await inApply;
      expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "rolled-back", from: 1 });
      release();
      const outcome = await opener;
      expect(outcome.ok).toBe(false);
      expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "rolled-back" } });
    });

    it("rejects a rolled-back journal with unknown fields", async () => {
      await seedV1();
      await fresh().write(
        JOURNAL,
        { phase: "rolled-back", from: 1, to: 2, stepId: "x", backups: [], extra: 1 },
        { expectedGeneration: 0 },
      );
      await expect(openManagedStore({ store: fresh(), steps: [], targetMajor: 1 })).rejects.toBeInstanceOf(
        StoreVersionRefusedError,
      );
    });
  });

  describe("rollback restore fence (#473)", () => {
    const two = (): MigrationStep => ({
      from: 1,
      to: 2,
      id: "rewrite-two",
      records: ["data/a.json", "data/b.json", "data/extra.json"],
      apply: async ({ store }) => {
        for (const rel of ["data/a.json", "data/b.json"]) {
          const cur = await store.read(rel, any);
          if (cur.status === "ok" && (cur.data as { v: string }).v === "new") continue;
          await store.write(rel, { v: "new" }, { expectedGeneration: cur.status === "ok" ? cur.generation : 0 });
        }
        const extra = await store.read("data/extra.json", any);
        if (extra.status === "absent") await store.write("data/extra.json", { made: true }, { expectedGeneration: 0 });
      },
    });
    const migrated = async (step: MigrationStep): Promise<void> => {
      await seedV1();
      await fresh().write("data/a.json", { v: "old" }, { expectedGeneration: 0 });
      await fresh().write("data/b.json", { v: "old" }, { expectedGeneration: 0 });
      await openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 });
    };
    /** Rolling back through this store crashes once on the first restore write or removal of one record. */
    function crashRestoring(target: string): RecordStore {
      const inner = fresh();
      let armed = true;
      const trip = (rel: string): void => {
        if (rel === target && armed) {
          armed = false;
          throw new Error("simulated crash");
        }
      };
      return {
        ...inner,
        write: async (rel, data, o) => {
          if (rel !== JOURNAL && rel !== VERSION) trip(rel);
          return inner.write(rel, data, o);
        },
        remove: async (rel, o) => {
          trip(rel);
          return inner.remove(rel, o);
        },
      };
    }

    it.each(["data/a.json", "data/b.json", "data/extra.json"])(
      "a crash while restoring %s leaves opens refused and a retry completes the rollback",
      async (target) => {
        const step = two();
        await migrated(step);
        await expect(
          rollbackManagedStore({ store: crashRestoring(target), steps: [step] }),
        ).rejects.toThrow("simulated crash");
        for (const resume of [false, true]) {
          await expect(
            openManagedStore({ store: fresh(), steps: [step], targetMajor: 2, resumeAfterRollback: resume }),
          ).rejects.toThrow(/rollback is in progress/);
        }
        expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "rolled-back", from: 1 });
        expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "old" } });
        expect(await fresh().read("data/b.json", any)).toMatchObject({ data: { v: "old" } });
        expect(await fresh().read("data/extra.json", any)).toEqual({ status: "absent" });
        expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
        expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "rolled-back" } });
      },
    );

    it("a crash after every record is restored but before the journal says rolled-back is refused on open", async () => {
      const step = two();
      await migrated(step);
      await expect(
        rollbackManagedStore({ store: crashOnce(JOURNAL, (d) => (d as { phase: string }).phase === "rolled-back"), steps: [step] }),
      ).rejects.toThrow("simulated crash");
      await expect(openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 })).rejects.toThrow(
        /rollback is in progress/,
      );
      expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "rolling-back" } });
      expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "rolled-back", from: 1 });
    });

    it("a rolling-back journal refuses an open and an unknown field in it is still rejected", async () => {
      const step = two();
      await migrated(step);
      const journal = await fresh().read(JOURNAL, any);
      if (journal.status !== "ok") throw new Error("expected a journal");
      const data = journal.data as Record<string, unknown>;
      await fresh().write(JOURNAL, { ...data, phase: "rolling-back" }, { expectedGeneration: journal.generation });
      await expect(openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 })).rejects.toThrow(
        /rollback is in progress/,
      );
      await fresh().write(JOURNAL, { ...data, phase: "rolling-back", extra: 1 }, { expectedGeneration: journal.generation + 1 });
      await expect(openManagedStore({ store: fresh(), steps: [step], targetMajor: 2 })).rejects.toThrow(/malformed or quarantined/);
    });

    it.each([false, true])(
      "an opener stalled inside apply cannot leave migrated records after a completed rollback (resume %s)",
      async (resume) => {
        await seedV1();
        await fresh().write("data/a.json", { v: "old" }, { expectedGeneration: 0 });
        await fresh().write("data/b.json", { v: "old" }, { expectedGeneration: 0 });
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        const inApply = new Promise<void>((r) => { entered = r; });
        const base = two();
        let stalled = false;
        const step: MigrationStep = {
          ...base,
          apply: async (ctx) => {
            if (!stalled) {
              stalled = true;
              entered();
              await gate;
            }
            await base.apply(ctx);
          },
        };
        const opener = openManagedStore({ store: fresh(), steps: [step], targetMajor: 2, resumeAfterRollback: resume })
          .then(() => "opened", (e: unknown) => e);
        await inApply;
        expect(await rollbackManagedStore({ store: fresh(), steps: [step] })).toEqual({ status: "rolled-back", from: 1 });
        release();
        const outcome = await opener;
        if (!resume) {
          expect(outcome).toBeInstanceOf(StoreVersionRefusedError);
          expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "old" } });
          expect(await fresh().read("data/b.json", any)).toMatchObject({ data: { v: "old" } });
          expect(await fresh().read("data/extra.json", any)).toEqual({ status: "absent" });
          expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 1 } });
        } else {
          // An explicit resume migrates forward again, from restored records, to a consistent v2.
          expect(outcome).toBe("opened");
          expect(await fresh().read("data/a.json", any)).toMatchObject({ data: { v: "new" } });
          expect(await fresh().read(VERSION, any)).toMatchObject({ data: { major: 2 } });
          expect(await fresh().read(JOURNAL, any)).toMatchObject({ data: { phase: "committed" } });
        }
      },
    );
  });
});
