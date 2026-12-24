import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOwnerTokenLock } from "../../../src/mcp/owner-token-lock.js";
import {
  RecordDigestConflictError,
  RecordQuarantinedError,
  RecordGenerationConflictError,
  createRecordStore,
  recordDigest,
} from "../../../src/mcp/record-store.js";

interface Counter {
  readonly n: number;
}

function isCounter(value: unknown): value is Counter {
  return typeof value === "object" && value !== null && typeof (value as { n?: unknown }).n === "number";
}

describe("record store", () => {
  let root: string;
  let storeRoot: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-rs-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function files(dir: string): string[] {
    // Takeover claims are kept until the stale-bound sweep, by design.
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.includes(".lock.takeover-")).sort() : [];
  }

  describe("failClosedOnQuarantine (opt-in)", () => {
    function corrupt(): string {
      fs.mkdirSync(path.join(storeRoot, "a"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(storeRoot, "a", "rec.json"), "{bad", { mode: 0o600 });
      return path.join(storeRoot, "a");
    }

    it("a non-mutating read reports an invalid record as quarantined without locking or moving it", async () => {
      const dir = corrupt();
      const store = createRecordStore({ root: storeRoot });
      const before = files(dir);
      const result = await store.read("a/rec.json", isCounter, { quarantine: false });
      expect(result.status).toBe("quarantined");
      expect(files(dir)).toEqual(before);
      expect(fs.readFileSync(path.join(dir, "rec.json"), "utf8")).toBe("{bad");
    });

    it("reads a missing record with a quarantine sibling as quarantined, not absent", async () => {
      const dir = corrupt();
      const store = createRecordStore({ root: storeRoot });
      expect((await store.read("a/rec.json", isCounter)).status).toBe("quarantined");
      expect((await store.read("a/rec.json", isCounter)).status).toBe("absent");
      const again = await store.read("a/rec.json", isCounter, { failClosedOnQuarantine: true });
      expect(again.status).toBe("quarantined");
      expect(files(dir).some((n) => n.includes(".quarantine."))).toBe(true);
    });

    it("refuses a create under the lock while a quarantine sibling exists, and writes nothing", async () => {
      const dir = corrupt();
      const store = createRecordStore({ root: storeRoot });
      await store.read("a/rec.json", isCounter);
      const before = files(dir);
      await expect(
        store.write("a/rec.json", { n: 1 }, { expectedGeneration: 0, failClosedOnQuarantine: true }),
      ).rejects.toBeInstanceOf(RecordQuarantinedError);
      expect(files(dir)).toEqual(before);
    });

    it("still allows recreation after quarantine when not opted in", async () => {
      corrupt();
      const store = createRecordStore({ root: storeRoot });
      await store.read("a/rec.json", isCounter);
      expect(await store.write("a/rec.json", { n: 1 }, { expectedGeneration: 0 })).toEqual({ generation: 1 });
    });
  });

  it("creates a record and reopens it from a fresh store with its generation", async () => {
    const first = createRecordStore({ root: storeRoot });
    expect(await first.read("a/rec.json", isCounter)).toEqual({ status: "absent" });
    expect(await first.write("a/rec.json", { n: 1 }, { expectedGeneration: 0 })).toEqual({ generation: 1 });

    const reopened = createRecordStore({ root: storeRoot });
    expect(await reopened.read("a/rec.json", isCounter)).toEqual({ status: "ok", generation: 1, data: { n: 1 } });
    expect(await reopened.write("a/rec.json", { n: 2 }, { expectedGeneration: 1 })).toEqual({ generation: 2 });
  });

  it("stores records privately and leaves no lock or temp file behind", async () => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("a/rec.json", { n: 1 }, { expectedGeneration: 0 });
    expect(fs.statSync(path.join(storeRoot, "a", "rec.json")).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(storeRoot, "a")).mode & 0o077).toBe(0);
    expect(files(path.join(storeRoot, "a"))).toEqual(["rec.json"]);
  });

  it("refuses a stale expected generation and keeps the record", async () => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    await expect(store.write("rec.json", { n: 9 }, { expectedGeneration: 0 }))
      .rejects.toBeInstanceOf(RecordGenerationConflictError);
    await expect(store.write("other.json", { n: 9 }, { expectedGeneration: 3 }))
      .rejects.toBeInstanceOf(RecordGenerationConflictError);
    expect(await store.read("rec.json", isCounter)).toEqual({ status: "ok", generation: 1, data: { n: 1 } });
    expect(await store.read("other.json", isCounter)).toEqual({ status: "absent" });
  });

  describe("remove of an invalid record", () => {
    const seed = async (): Promise<{ store: ReturnType<typeof createRecordStore>; digest: string }> => {
      const store = createRecordStore({ root: storeRoot });
      await store.write("a/rec.json", { n: 1 }, { expectedGeneration: 0 });
      const digest = recordDigest({ n: 1 });
      fs.writeFileSync(path.join(storeRoot, "a", "rec.json"), "{bad", { mode: 0o600 });
      return { store, digest };
    };

    it("refuses a digest-guarded removal and leaves the record where it is", async () => {
      const { store, digest } = await seed();
      await expect(store.remove("a/rec.json", { expectedGeneration: 1, expectedDigest: digest })).rejects.toBeInstanceOf(RecordDigestConflictError);
      expect(files(path.join(storeRoot, "a"))).toEqual(["rec.json"]);
      expect(fs.readFileSync(path.join(storeRoot, "a", "rec.json"), "utf8")).toBe("{bad");
    });

    it("still quarantines it for a generation-only removal", async () => {
      const { store } = await seed();
      await expect(store.remove("a/rec.json", { expectedGeneration: 1 })).rejects.toBeInstanceOf(RecordGenerationConflictError);
      const left = files(path.join(storeRoot, "a"));
      expect(left).toHaveLength(1);
      expect(left[0]).toMatch(/^rec\.json\.quarantine\./);
    });
  });

  it("loses no update across concurrent read-modify-write writers", async () => {
    const store = createRecordStore({ root: storeRoot });
    async function increment(): Promise<void> {
      for (;;) {
        const current = await store.read("c.json", isCounter);
        const [generation, n] = current.status === "ok" ? [current.generation, current.data.n] : [0, 0];
        try {
          await store.write("c.json", { n: n + 1 }, { expectedGeneration: generation });
          return;
        } catch (error) {
          if (!(error instanceof RecordGenerationConflictError)) throw error;
        }
      }
    }
    await Promise.all(Array.from({ length: 12 }, increment));
    expect(await store.read("c.json", isCounter)).toEqual({ status: "ok", generation: 12, data: { n: 12 } });
  });

  it("keeps the previous record when the writer process dies before the rename", async () => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    const script = path.join(root, "crash.mts");
    fs.writeFileSync(script, `
      import { createRecordStore } from ${JSON.stringify(path.resolve("src/mcp/record-store.ts"))};
      const store = createRecordStore({ root: process.argv[2], hooks: { beforeRename: () => process.kill(process.pid, "SIGKILL") } });
      await store.write("rec.json", { n: 2 }, { expectedGeneration: 1 });
    `);
    const signal = await new Promise<string | null>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", script, storeRoot], { cwd: path.resolve("."), stdio: "ignore" });
      child.on("exit", (_code, sig) => { resolve(sig); });
    });
    expect(signal).toBe("SIGKILL");

    const reopened = createRecordStore({ root: storeRoot });
    expect(await reopened.read("rec.json", isCounter)).toEqual({ status: "ok", generation: 1, data: { n: 1 } });
    expect(files(storeRoot).some((name) => name.endsWith(".tmp"))).toBe(true);
    const lockLeft = files(storeRoot).includes("rec.json.lock");

    // A dead writer's temp file and lock must not block or pollute later writes.
    if (lockLeft) fs.utimesSync(path.join(storeRoot, "rec.json.lock"), new Date(0), new Date(0));
    const recovering = createRecordStore({ root: storeRoot, staleLockMs: 1 });
    await recovering.write("rec.json", { n: 3 }, { expectedGeneration: 1 });
    expect(await recovering.read("rec.json", isCounter)).toEqual({ status: "ok", generation: 2, data: { n: 3 } });
    expect(files(storeRoot)).toEqual(["rec.json"]);
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["a non-envelope document", JSON.stringify({ n: 1 })],
    ["data failing the guard", JSON.stringify({ schemaVersion: 1, generation: 1, data: { n: "x" } })],
    ["an unknown schema version", JSON.stringify({ schemaVersion: 2, generation: 1, data: { n: 1 } })],
  ])("quarantines %s and lets a later write recreate the record", async (_label, raw) => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    fs.writeFileSync(path.join(storeRoot, "rec.json"), raw, { mode: 0o600 });

    const result = await store.read("rec.json", isCounter);
    expect(result.status).toBe("quarantined");
    if (result.status !== "quarantined") return;
    expect(fs.readFileSync(result.quarantinePath, "utf8")).toBe(raw);
    expect(files(storeRoot).includes("rec.json")).toBe(false);
    expect(await store.read("rec.json", isCounter)).toEqual({ status: "absent" });

    await store.write("rec.json", { n: 5 }, { expectedGeneration: 0 });
    expect(await store.read("rec.json", isCounter)).toEqual({ status: "ok", generation: 1, data: { n: 5 } });
  });

  it("refuses every operation through a symlinked parent directory", async () => {
    const outside = createRecordStore({ root: path.join(root, "outside") });
    await outside.write("b/rec.json", { n: 1 }, { expectedGeneration: 0 });
    const store = createRecordStore({ root: storeRoot });
    await store.write("a/own.json", { n: 1 }, { expectedGeneration: 0 });
    fs.symlinkSync(path.join(root, "outside", "b"), path.join(storeRoot, "a", "link"));
    const rec = "a/link/rec.json";
    await expect(store.read(rec, isCounter)).rejects.toThrow("unsafe");
    await expect(store.read(rec, isCounter, { quarantine: false })).rejects.toThrow("unsafe");
    await expect(store.listNames("a/link")).rejects.toThrow("unsafe");
    await expect(store.findQuarantine(rec)).rejects.toThrow("unsafe");
    await expect(store.quarantine(rec, "test")).rejects.toThrow("unsafe");
    await expect(store.remove(rec, { expectedGeneration: 1 })).rejects.toThrow("unsafe");
    expect(files(path.join(root, "outside", "b"))).toEqual(["rec.json"]);
    // Absent directories still read as absent.
    expect(await store.listNames("nope/deeper")).toEqual([]);
    expect(await store.read("nope/deeper/rec.json", isCounter)).toEqual({ status: "absent" });
  });

  describe("renewing a held lock", () => {
    const lockFile = (): string => path.join(storeRoot, "a", "rec.json.lock");
    const age = (ms: number): void => { fs.utimesSync(lockFile(), new Date(Date.now() - ms), new Date(Date.now() - ms)); };

    it("makes a live lock fresh again", async () => {
      const store = createRecordStore({ root: storeRoot, staleLockMs: 10_000 });
      await store.withLock("a/rec.json", async (hold) => {
        age(6_000);
        expect(await hold.renew()).toBe(true);
        expect(Date.now() - fs.statSync(lockFile()).mtimeMs).toBeLessThan(4_000);
      });
      expect(fs.existsSync(lockFile())).toBe(false);
    });

    it("reports a stale lock as lost, because a contender may already be replacing it", async () => {
      const store = createRecordStore({ root: storeRoot, staleLockMs: 10_000 });
      await store.withLock("a/rec.json", async (hold) => {
        age(10_001);
        expect(await hold.renew()).toBe(false);
      });
    });

    it("reports a lock that was taken over or removed as lost", async () => {
      const store = createRecordStore({ root: storeRoot, staleLockMs: 10_000 });
      await store.withLock("a/rec.json", async (hold) => {
        age(10_001);
        await store.withLock("a/rec.json", async (thief) => {
          expect(await hold.renew()).toBe(false);
          expect(await thief.renew()).toBe(true);
        });
        expect(await hold.renew()).toBe(false);
      });
    });
  });

  it("quarantines a symlinked record without following it", async () => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("seed.json", { n: 1 }, { expectedGeneration: 0 });
    const outside = path.join(root, "outside.json");
    fs.writeFileSync(outside, "{}", { mode: 0o600 });
    fs.symlinkSync(outside, path.join(storeRoot, "rec.json"));
    const result = await store.read("rec.json", isCounter);
    expect(result.status).toBe("quarantined");
    expect(fs.readFileSync(outside, "utf8")).toBe("{}");
  });

  it("refuses a permissive record in place instead of reading or quarantining it", async () => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    fs.chmodSync(path.join(storeRoot, "rec.json"), 0o644);
    await expect(store.read("rec.json", isCounter)).rejects.toThrow(/non-private/u);
    await expect(store.write("rec.json", { n: 2 }, { expectedGeneration: 1 })).rejects.toThrow(/non-private/u);
    expect(files(storeRoot)).toEqual(["rec.json"]);
  });

  it.each(["../escape.json", "/abs.json", "a/../../escape.json", ""])("refuses the path %j outside the store", async (rel) => {
    const store = createRecordStore({ root: storeRoot });
    await expect(store.write(rel, { n: 1 }, { expectedGeneration: 0 })).rejects.toThrow(/outside|unsafe/u);
    await expect(store.read(rel, isCounter)).rejects.toThrow(/outside|unsafe/u);
    expect(fs.existsSync(path.join(root, "escape.json"))).toBe(false);
  });

  it("refuses a record owned by another user without quarantining it", async () => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    const uid = process.getuid?.() ?? 0;
    const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    try {
      await expect(store.read("rec.json", isCounter)).rejects.toThrow(/not owned/u);
      await expect(store.write("rec.json", { n: 2 }, { expectedGeneration: 1 })).rejects.toThrow(/not owned/u);
      await expect(store.write("a/rec.json", { n: 2 }, { expectedGeneration: 0 })).rejects.toThrow(/not owned/u);
    } finally {
      spy.mockRestore();
    }
    expect(files(storeRoot)).toEqual(["rec.json"]);
  });

  it("quarantines a directory at the record path and lets a write recreate it", async () => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("seed.json", { n: 1 }, { expectedGeneration: 0 });
    fs.mkdirSync(path.join(storeRoot, "rec.json"), { mode: 0o700 });
    const result = await store.read("rec.json", isCounter);
    expect(result.status).toBe("quarantined");
    if (result.status !== "quarantined") return;
    expect(fs.statSync(result.quarantinePath).isDirectory()).toBe(true);
    await store.write("rec.json", { n: 4 }, { expectedGeneration: 0 });
    expect(await store.read("rec.json", isCounter)).toEqual({ status: "ok", generation: 1, data: { n: 4 } });
  });

  it("lets exactly one of many contenders win over a stale lock", async () => {
    const seed = createRecordStore({ root: storeRoot });
    await seed.write("rec.json", { n: 0 }, { expectedGeneration: 0 });
    const lock = path.join(storeRoot, "rec.json.lock");
    fs.writeFileSync(lock, "dead-owner", { mode: 0o600 });
    fs.utimesSync(lock, new Date(0), new Date(0));
    // The planted lock dates from 1970. The bound is generous so that no live holder looks dead on
    // a loaded machine: its successor would sweep its temp file and its rename would fail with ENOENT.
    const stores = Array.from({ length: 32 }, () => createRecordStore({ root: storeRoot, staleLockMs: 5_000 }));
    const outcomes = await Promise.allSettled(
      stores.map((store, i) => store.write("rec.json", { n: i + 1 }, { expectedGeneration: 1 })),
    );
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    for (const o of outcomes) {
      if (o.status === "rejected") expect(o.reason).toBeInstanceOf(RecordGenerationConflictError);
    }
    expect(files(storeRoot)).toEqual(["rec.json"]);
    const final = await seed.read("rec.json", isCounter);
    expect(final.status === "ok" && final.generation).toBe(2);
  });

  it("restores a live lock that replaced the stale one during takeover", async () => {
    const lock = path.join(storeRoot, "rec.json.lock");
    fs.mkdirSync(storeRoot, { mode: 0o700 });
    fs.writeFileSync(lock, "dead-owner", { mode: 0o600 });
    fs.utimesSync(lock, new Date(0), new Date(0));
    let swapped = false;
    const store = createRecordStore({
      root: storeRoot,
      staleLockMs: 1000,
      lockWaitMs: 80,
      hooks: {
        beforeTakeover: () => {
          if (swapped) return;
          swapped = true;
          fs.rmSync(lock, { force: true });
          fs.writeFileSync(lock, "live-owner", { mode: 0o600 });
        },
      },
    });
    await expect(store.write("rec.json", { n: 1 }, { expectedGeneration: 0 })).rejects.toThrow(/lock/u);
    expect(fs.readFileSync(lock, "utf8")).toBe("live-owner");
  });

  it("never leaves the lock path empty while a live lock is under takeover", async () => {
    const lock = path.join(storeRoot, "rec.json.lock");
    fs.mkdirSync(storeRoot, { mode: 0o700 });
    fs.writeFileSync(lock, "dead-owner", { mode: 0o600 });
    fs.utimesSync(lock, new Date(0), new Date(0));
    let swapped = false;
    const store = createRecordStore({
      root: storeRoot,
      staleLockMs: 1000,
      lockWaitMs: 150,
      hooks: {
        beforeTakeover: () => {
          if (swapped) return;
          swapped = true;
          // A legitimate takeover by another contender lands first.
          const next = `${lock}.live`;
          fs.writeFileSync(next, "live-owner", { mode: 0o600 });
          fs.renameSync(next, lock);
        },
      },
    });
    let vacant = 0;
    const watch = { running: true };
    const watcher = (async () => {
      while (watch.running) {
        if (!fs.existsSync(lock)) vacant += 1;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
    await expect(store.write("rec.json", { n: 1 }, { expectedGeneration: 0 })).rejects.toThrow(/lock/u);
    watch.running = false;
    await watcher;
    expect(vacant).toBe(0);
    expect(fs.readFileSync(lock, "utf8")).toBe("live-owner");
  });

  describe("owner-token lock takeover", () => {
    function staleLock(): string {
      fs.mkdirSync(storeRoot, { mode: 0o700 });
      const lock = path.join(storeRoot, "x.lock");
      fs.writeFileSync(lock, "dead-owner", { mode: 0o600 });
      fs.utimesSync(lock, new Date(0), new Date(0));
      return lock;
    }

    it("does not let a slow contender replace a lock another contender already took over", async () => {
      const lock = staleLock();
      const fast = createOwnerTokenLock({ staleLockMs: 1000, lockWaitMs: 50 });
      let fastToken: string | undefined;
      let ran = false;
      const slow = createOwnerTokenLock({
        staleLockMs: 1000,
        lockWaitMs: 50,
        beforeClaim: async () => {
          if (ran) return;
          ran = true;
          fastToken = await fast.acquire(lock);
        },
      });
      await expect(slow.acquire(lock)).rejects.toThrow(/lock/u);
      expect(fs.readFileSync(lock, "utf8")).toBe(fastToken);
    });

    it("backs off when the lock moved on after the claim", async () => {
      const lock = staleLock();
      let ran = false;
      const contender = createOwnerTokenLock({
        staleLockMs: 1000,
        lockWaitMs: 50,
        afterClaim: () => {
          if (ran) return;
          ran = true;
          const next = `${lock}.live`;
          fs.writeFileSync(next, "live-owner", { mode: 0o600 });
          fs.renameSync(next, lock);
        },
      });
      await expect(contender.acquire(lock)).rejects.toThrow(/lock/u);
      expect(fs.readFileSync(lock, "utf8")).toBe("live-owner");
    });
  });

  for (const seam of ["beforeClaim", "afterClaim"] as const) {
    it(`never lets a renewing holder and a contender both hold the lock (renewed at ${seam})`, async () => {
      fs.mkdirSync(storeRoot, { mode: 0o700 });
      const lock = path.join(storeRoot, "x.lock");
      // The contender's shorter bound puts the lock past it while the holder may still renew.
      const holder = createOwnerTokenLock({ staleLockMs: 60_000, lockWaitMs: 50 });
      const token = await holder.acquire(lock);
      fs.utimesSync(lock, new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
      const renewals: boolean[] = [];
      const contender = createOwnerTokenLock({
        staleLockMs: 10_000,
        lockWaitMs: 50,
        [seam]: async () => { if (renewals.length === 0) renewals.push(await holder.renew(lock, token)); },
      });
      await expect(contender.acquire(lock)).rejects.toThrow(/lock/u);
      expect(renewals).toHaveLength(1);
      expect(fs.readFileSync(lock, "utf8")).toBe(token);
      // Backing off leaves nothing that blocks a later takeover or renewal.
      expect(await holder.renew(lock, token)).toBe(true);
    });
  }

  it("reports the lock as lost while a takeover of it is under way", async () => {
    fs.mkdirSync(storeRoot, { mode: 0o700 });
    const lock = path.join(storeRoot, "x.lock");
    const holder = createOwnerTokenLock({ staleLockMs: 60_000, lockWaitMs: 50 });
    const token = await holder.acquire(lock);
    fs.writeFileSync(`${lock}.takeover-${token}.own`, "contender", { mode: 0o600 });
    expect(await holder.renew(lock, token)).toBe(false);
  });

  it("removes abandoned staging files older than the stale bound", async () => {
    fs.mkdirSync(storeRoot, { mode: 0o700 });
    const old = path.join(storeRoot, "rec.json.lock.abandoned.own");
    const fresh = path.join(storeRoot, "rec.json.lock.inflight.own");
    fs.writeFileSync(old, "x", { mode: 0o600 });
    fs.writeFileSync(fresh, "x", { mode: 0o600 });
    fs.utimesSync(old, new Date(0), new Date(0));
    const store = createRecordStore({ root: storeRoot, staleLockMs: 1000 });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("does not release a lock that another owner took over", async () => {
    const lock = path.join(storeRoot, "rec.json.lock");
    const store = createRecordStore({
      root: storeRoot,
      hooks: {
        beforeRename: () => {
          fs.rmSync(lock, { force: true });
          fs.writeFileSync(lock, "someone-else", { mode: 0o600 });
        },
      },
    });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    expect(fs.readFileSync(lock, "utf8")).toBe("someone-else");
  });

  it("does not quarantine on read while a writer holds the record lock", async () => {
    const store = createRecordStore({ root: storeRoot, lockWaitMs: 60 });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    fs.writeFileSync(path.join(storeRoot, "rec.json"), "{torn", { mode: 0o600 });
    fs.writeFileSync(path.join(storeRoot, "rec.json.lock"), "writer", { mode: 0o600 });
    await expect(store.read("rec.json", isCounter)).rejects.toThrow(/lock/u);
    expect(fs.readFileSync(path.join(storeRoot, "rec.json"), "utf8")).toBe("{torn");
  });

  it.each([
    ["undefined", undefined],
    ["a dropped undefined key", { n: 1, extra: undefined }],
    ["NaN", { n: Number.NaN }],
    ["a Date", { n: 1, at: new Date(0) }],
  ])("rejects data that does not survive a JSON round trip: %s", async (_label, data) => {
    const store = createRecordStore({ root: storeRoot });
    await store.write("rec.json", { n: 1 }, { expectedGeneration: 0 });
    await expect(store.write("rec.json", data, { expectedGeneration: 1 })).rejects.toThrow(/JSON/u);
    expect(await store.read("rec.json", isCounter)).toEqual({ status: "ok", generation: 1, data: { n: 1 } });
    expect(files(storeRoot)).toEqual(["rec.json"]);
  });
});
