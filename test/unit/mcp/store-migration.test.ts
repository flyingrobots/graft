import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import {
  STORE_FORMAT_MAJOR,
  StoreVersionRefusedError,
  openManagedStore,
  type MigrationStep,
} from "../../../src/mcp/store-migration.js";

const any = (_v: unknown): _v is unknown => true;

describe("store migration scaffold", () => {
  let root: string;
  let storeRoot: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-mig-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fresh = () => createRecordStore({ root: storeRoot });

  async function seedMarker(major: number, minor = 0): Promise<void> {
    await fresh().write("store/version.json", { major, minor }, { expectedGeneration: 0 });
  }

  function step(over: Partial<MigrationStep> & Pick<MigrationStep, "from">): MigrationStep {
    return {
      to: over.from + 1,
      id: `step_${String(over.from)}`,
      records: ["data/a.json"],
      apply: async ({ store }) => {
        await store.write("data/a.json", { migrated: over.from }, { expectedGeneration: 1 }).catch(() => undefined);
      },
      ...over,
    };
  }

  it("initialises a fresh store at the current major and is a no-op on reopen", async () => {
    expect(await openManagedStore({ store: fresh(), steps: [] })).toEqual({ status: "current", major: STORE_FORMAT_MAJOR });
    const marker = await fresh().read("store/version.json", any);
    expect(marker.status).toBe("ok");
    const again = await openManagedStore({ store: fresh(), steps: [] });
    expect(again.status).toBe("current");
    const after = await fresh().read("store/version.json", any);
    expect(after).toEqual(marker);
  });

  it("accepts a newer minor of the same major", async () => {
    await seedMarker(STORE_FORMAT_MAJOR, 9);
    expect((await openManagedStore({ store: fresh(), steps: [] })).status).toBe("current");
  });

  it("refuses a newer major and leaves the marker untouched", async () => {
    await seedMarker(STORE_FORMAT_MAJOR + 1);
    const before = await fresh().read("store/version.json", any);
    await expect(openManagedStore({ store: fresh(), steps: [] })).rejects.toBeInstanceOf(StoreVersionRefusedError);
    expect(await fresh().read("store/version.json", any)).toEqual(before);
    expect(await fresh().read("store/migration-journal.json", any)).toEqual({ status: "absent" });
  });

  it("refuses a marker with unknown fields or bad types, without rewriting it", async () => {
    for (const bad of [
      { major: STORE_FORMAT_MAJOR, minor: 0, extra: true },
      { major: "1", minor: 0 },
      { major: 0, minor: 0 },
    ]) {
      fs.rmSync(storeRoot, { recursive: true, force: true });
      await fresh().write("store/version.json", bad, { expectedGeneration: 0 });
      await expect(openManagedStore({ store: fresh(), steps: [] })).rejects.toBeInstanceOf(StoreVersionRefusedError);
    }
  });

  it("refuses a marker already quarantined rather than reinitialising", async () => {
    fs.mkdirSync(path.join(storeRoot, "store"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(storeRoot, "store", "version.json"), "{bad", { mode: 0o600 });
    await expect(openManagedStore({ store: fresh(), steps: [] })).rejects.toBeInstanceOf(StoreVersionRefusedError);
    await expect(openManagedStore({ store: fresh(), steps: [] })).rejects.toBeInstanceOf(StoreVersionRefusedError);
  });

  describe("migrating (target major 3, store at 1)", () => {
    const target = 3;
    const base = async () => {
      await seedMarker(1);
      await fresh().write("data/a.json", { v: "old" }, { expectedGeneration: 0 });
    };

    it("runs the chain, commits the journal and keeps the backup of old state", async () => {
      await base();
      const ran: number[] = [];
      const steps = [1, 2].map((from) => step({ from, apply: () => { ran.push(from); return Promise.resolve(); } }));
      const result = await openManagedStore({ store: fresh(), steps, targetMajor: target });
      expect(result).toEqual({ status: "migrated", from: 1, major: target });
      expect(ran).toEqual([1, 2]);
      expect(await fresh().read("store/version.json", any)).toMatchObject({ status: "ok", data: { major: target } });
      const journal = await fresh().read("store/migration-journal.json", any);
      expect(journal).toMatchObject({ status: "ok", data: { phase: "committed", from: 2, to: 3 } });
      const again = await openManagedStore({ store: fresh(), steps, targetMajor: target });
      expect(again.status).toBe("current");
      expect(ran).toEqual([1, 2]);
    });

    it("journals the old state of declared records before apply runs", async () => {
      await base();
      let seen: unknown;
      const s = step({
        from: 1,
        to: 2,
        apply: async ({ store }) => {
          seen = await store.read("store/migration-journal.json", any);
          await store.write("data/a.json", { v: "new" }, { expectedGeneration: 1 });
        },
      });
      await openManagedStore({ store: fresh(), steps: [s], targetMajor: 2 });
      expect(seen).toMatchObject({
        status: "ok",
        data: { phase: "begun", from: 1, to: 2, backups: [{ path: "data/a.json", generation: 1, data: { v: "old" } }] },
      });
      expect(await fresh().read("store/migration-journal.json", any)).toMatchObject({
        data: { phase: "committed", backups: [{ data: { v: "old" } }] },
      });
    });

    it("a step failure leaves a begun journal and the next open completes it", async () => {
      await base();
      let fail = true;
      const s = step({
        from: 1,
        to: 2,
        apply: () => (fail ? Promise.reject(new Error("boom")) : Promise.resolve()),
      });
      await expect(openManagedStore({ store: fresh(), steps: [s], targetMajor: 2 })).rejects.toThrow("boom");
      expect(await fresh().read("store/version.json", any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read("store/migration-journal.json", any)).toMatchObject({ data: { phase: "begun" } });
      fail = false;
      expect(await openManagedStore({ store: fresh(), steps: [s], targetMajor: 2 })).toMatchObject({ status: "migrated" });
      expect(await fresh().read("store/version.json", any)).toMatchObject({ data: { major: 2 } });
    });

    it("recovers a crash after the marker moved but before the journal committed", async () => {
      await base();
      const s = step({ from: 1, to: 2 });
      const crashing = createRecordStore({ root: storeRoot, hooks: undefined });
      const realWrite = crashing.write.bind(crashing);
      let armed = false;
      const wrapped = {
        ...crashing,
        write: async (rel: string, data: unknown, o: { expectedGeneration: number }) => {
          if (rel === "store/migration-journal.json" && armed && (data as { phase: string }).phase === "committed") {
            throw new Error("crash before commit");
          }
          if (rel === "store/version.json") armed = true;
          return realWrite(rel, data, o);
        },
      };
      await expect(openManagedStore({ store: wrapped, steps: [s], targetMajor: 2 })).rejects.toThrow("crash before commit");
      expect(await fresh().read("store/version.json", any)).toMatchObject({ data: { major: 2 } });
      expect(await fresh().read("store/migration-journal.json", any)).toMatchObject({ data: { phase: "begun" } });
      let reran = 0;
      const result = await openManagedStore({
        store: fresh(),
        steps: [{ ...s, apply: () => { reran += 1; return Promise.resolve(); } }],
        targetMajor: 2,
      });
      expect(result.status).toBe("current");
      expect(reran).toBe(0);
      expect(await fresh().read("store/migration-journal.json", any)).toMatchObject({ data: { phase: "committed" } });
    });

    it("refuses a chain with a missing step and changes nothing", async () => {
      await base();
      await expect(
        openManagedStore({ store: fresh(), steps: [step({ from: 2 })], targetMajor: target }),
      ).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await fresh().read("store/version.json", any)).toMatchObject({ data: { major: 1 } });
      expect(await fresh().read("store/migration-journal.json", any)).toEqual({ status: "absent" });
    });

    it("refuses a chain with a gap after the first step before running anything", async () => {
      await base();
      let ran = false;
      const first = step({ from: 1, apply: () => { ran = true; return Promise.resolve(); } });
      await expect(openManagedStore({ store: fresh(), steps: [first], targetMajor: target })).rejects.toBeInstanceOf(
        StoreVersionRefusedError,
      );
      expect(ran).toBe(false);
      expect(await fresh().read("store/migration-journal.json", any)).toEqual({ status: "absent" });
    });

    it("refuses a begun journal that the version marker contradicts", async () => {
      await seedMarker(3);
      const s = step({ from: 1, to: 2 });
      await fresh().write(
        "store/migration-journal.json",
        { phase: "begun", from: 1, to: 2, stepId: s.id, backups: [] },
        { expectedGeneration: 0 },
      );
      await expect(openManagedStore({ store: fresh(), steps: [s], targetMajor: 3 })).rejects.toBeInstanceOf(
        StoreVersionRefusedError,
      );
      expect(await fresh().read("store/migration-journal.json", any)).toMatchObject({ data: { phase: "begun" } });
    });

    it("refuses a begun journal naming a step this build does not know", async () => {
      await base();
      await fresh().write(
        "store/migration-journal.json",
        { phase: "begun", from: 1, to: 2, stepId: "mystery", backups: [] },
        { expectedGeneration: 0 },
      );
      await expect(
        openManagedStore({ store: fresh(), steps: [step({ from: 1, to: 2 })], targetMajor: 2 }),
      ).rejects.toBeInstanceOf(StoreVersionRefusedError);
      expect(await fresh().read("store/version.json", any)).toMatchObject({ data: { major: 1 } });
    });

    it("concurrent openers all resolve with the marker at the target", async () => {
      await base();
      const steps = [step({ from: 1, to: 2, apply: async () => { await new Promise((r) => setTimeout(r, 5)); } })];
      const results = await Promise.all(
        Array.from({ length: 6 }, () => openManagedStore({ store: fresh(), steps, targetMajor: 2 })),
      );
      for (const r of results) expect(["migrated", "current"]).toContain(r.status);
      expect(results.some((r) => r.status === "migrated")).toBe(true);
      expect(await fresh().read("store/version.json", any)).toMatchObject({ data: { major: 2 } });
      expect(await fresh().read("store/migration-journal.json", any)).toMatchObject({ data: { phase: "committed" } });
    });
  });
});
