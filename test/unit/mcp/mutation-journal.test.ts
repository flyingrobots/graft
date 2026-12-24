import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOperationPlan, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import { createMutationJournal, type ApplyContext } from "../../../src/mcp/mutation-journal.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";

const NOW = new Date("2026-06-19T00:30:00.000Z");

function plan(over: { targets?: string[]; expiresAt?: string } = {}): OperationPlan {
  const targets = over.targets ?? ["hb_a/provider"];
  const r = buildOperationPlan({
    operation: "track",
    workspaceId: "ws_abc",
    incarnationId: "wi_cur",
    createdAt: "2026-06-19T00:00:00.000Z",
    expiresAt: over.expiresAt ?? "2026-06-19T01:00:00.000Z",
    preconditions: { grantEpoch: 7 },
    effects: { targets, writeTargets: targets, targetRepoMutation: false, retainedArtifacts: [] },
    residualRecords: [],
    approval: {},
  });
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

describe("mutation journal", () => {
  let root: string;
  let store: RecordStore;
  let generation: number;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-mj-")));
    store = createRecordStore({ root: path.join(root, "home") });
    generation = 0;
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fence = () => ({ resource: "ws_abc", generation });
  const journalOver = (s: RecordStore) =>
    createMutationJournal({ store: s, fenceReader: () => Promise.resolve(generation), now: () => NOW });

  /** The caller's apply must advance the fenced resource by compare-and-set. */
  const casApply = (log: string[], yieldToLoop = false) => async (ctx: ApplyContext) => {
    // A macrotask yield lets concurrent executes interleave; the asserted outcomes hold for any interleaving, so no timer is needed.
    if (yieldToLoop) await new Promise<void>((r) => setImmediate(r));
    if (generation !== ctx.fence.generation) throw new Error("resource generation moved");
    generation += 1;
    log.push(ctx.operationId);
    return { applied: generation };
  };

  it("commits once and replays the stored result without applying again", async () => {
    const j = journalOver(store);
    const log: string[] = [];
    const first = await j.execute({ idempotencyKey: "k1", plan: plan(), fence: fence(), apply: casApply(log) });
    expect(first).toMatchObject({ status: "committed", replayed: false, result: { applied: 1 } });
    const again = await j.execute({ idempotencyKey: "k1", plan: plan(), fence: { resource: "ws_abc", generation: 0 }, apply: casApply(log) });
    expect(again).toMatchObject({ status: "committed", replayed: true, result: { applied: 1 } });
    expect(log).toHaveLength(1);
    expect(generation).toBe(1);
  });

  it("refuses a key reused for a different plan", async () => {
    const j = journalOver(store);
    const log: string[] = [];
    await j.execute({ idempotencyKey: "k1", plan: plan(), fence: fence(), apply: casApply(log) });
    const other = await j.execute({ idempotencyKey: "k1", plan: plan({ targets: ["hb_b/provider"] }), fence: fence(), apply: casApply(log) });
    expect(other).toMatchObject({ status: "refused", reason: "IDEMPOTENCY_KEY_REUSED" });
    expect(log).toHaveLength(1);
  });

  it("refuses an expired plan and a stale fence without applying or journaling", async () => {
    const j = journalOver(store);
    const log: string[] = [];
    const expired = await j.execute({ idempotencyKey: "e", plan: plan({ expiresAt: "2026-06-19T00:10:00.000Z" }), fence: fence(), apply: casApply(log) });
    expect(expired).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
    generation = 5;
    const stale = await j.execute({ idempotencyKey: "s", plan: plan(), fence: { resource: "ws_abc", generation: 4 }, apply: casApply(log) });
    expect(stale).toMatchObject({ status: "refused", reason: "FENCE_STALE" });
    expect(log).toHaveLength(0);
    expect(await j.inspect("e")).toBeUndefined();
    expect(await j.inspect("s")).toBeUndefined();
  });

  it("aborts without applying when the fence moves between the early check and prepare", async () => {
    let reads = 0;
    const j = createMutationJournal({
      store,
      fenceReader: () => Promise.resolve(reads++ === 0 ? 0 : 1),
      now: () => NOW,
    });
    const log: string[] = [];
    const r = await j.execute({ idempotencyKey: "m", plan: plan(), fence: fence(), apply: casApply(log) });
    expect(r).toMatchObject({ status: "refused", reason: "FENCE_STALE" });
    expect(log).toHaveLength(0);
    expect(await j.inspect("m")).toMatchObject({ state: "aborted" });
  });

  it("records a failed apply as aborted and allows a retry under the same key", async () => {
    const j = journalOver(store);
    const failed = await j.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: () => Promise.reject(new Error("boom")) });
    expect(failed).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await j.inspect("k")).toMatchObject({ state: "aborted", attempts: 1 });
    const log: string[] = [];
    const retry = await j.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply(log) });
    expect(retry).toMatchObject({ status: "committed", replayed: false });
    expect(await j.inspect("k")).toMatchObject({ state: "committed", attempts: 2 });
  });

  describe("concurrency", () => {
    it("applies exactly once when one key is executed concurrently", async () => {
      const j = journalOver(store);
      const log: string[] = [];
      const results = await Promise.all(
        Array.from({ length: 8 }, () => j.execute({ idempotencyKey: "same", plan: plan(), fence: fence(), apply: casApply(log, true) })),
      );
      expect(log).toHaveLength(1);
      expect(generation).toBe(1);
      expect(results.filter((r) => r.status === "committed" && !r.replayed)).toHaveLength(1);
      for (const r of results) {
        if (r.status === "refused") expect(r.reason).toBe("IN_PROGRESS");
      }
      expect(await j.inspect("same")).toMatchObject({ state: "committed" });
    });

    it("lets only one of two different keys at the same fence mutate the resource", async () => {
      const j = journalOver(store);
      const log: string[] = [];
      const [a, b] = await Promise.all([
        j.execute({ idempotencyKey: "a", plan: plan(), fence: fence(), apply: casApply(log, true) }),
        j.execute({ idempotencyKey: "b", plan: plan({ targets: ["hb_b/provider"] }), fence: fence(), apply: casApply(log, true) }),
      ]);
      expect(generation).toBe(1);
      expect(log).toHaveLength(1);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual(["committed", "refused"]);
    });
  });

  describe("restart and reconciliation", () => {
    /** A store whose Nth write throws, simulating a crash around a journal write. */
    function crashingStore(failOnWrite: number): RecordStore {
      let n = 0;
      return {
        ...store,
        read: store.read.bind(store),
        write: (rel, data, opts) => {
          n += 1;
          if (n === failOnWrite) return Promise.reject(new Error("simulated crash"));
          return store.write(rel, data, opts);
        },
      };
    }

    it("leaves a prepared record when the commit write is lost, and reconciles it to committed after restart", async () => {
      const log: string[] = [];
      const crashing = journalOver(crashingStore(2));
      await expect(crashing.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply(log) })).rejects.toThrow("simulated crash");
      expect(generation).toBe(1);
      const restarted = journalOver(store);
      expect(await restarted.inspect("k")).toMatchObject({ state: "prepared" });
      const retry = await restarted.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply(log) });
      expect(retry).toMatchObject({ status: "refused", reason: "IN_PROGRESS" });
      const report = await restarted.reconcile(() => Promise.resolve({ outcome: "applied", result: { applied: 1 } }));
      expect(report.committed).toHaveLength(1);
      const after = await restarted.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply(log) });
      expect(after).toMatchObject({ status: "committed", replayed: true, result: { applied: 1 } });
      expect(log).toHaveLength(1);
    });

    it("aborts a prepared operation that did not apply, allowing a clean retry", async () => {
      const crashing = journalOver(crashingStore(1));
      // The prepare write itself is lost: nothing is journaled and nothing applies.
      await expect(crashing.execute({ idempotencyKey: "p", plan: plan(), fence: fence(), apply: casApply([]) })).rejects.toThrow("simulated crash");
      expect(await journalOver(store).inspect("p")).toBeUndefined();
      // Now a prepared record whose apply never ran (crash in apply is simulated by a hung prepare).
      const j = journalOver(store);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let entered!: () => void;
      const applyEntered = new Promise<void>((r) => { entered = r; });
      // The journal writes the prepared record before calling apply, so entry proves the prepare is durable.
      const pending = j.execute({ idempotencyKey: "q", plan: plan(), fence: fence(), apply: async () => { entered(); await gate; throw new Error("process died"); } });
      await applyEntered;
      const restarted = journalOver(store);
      const report = await restarted.reconcile(() => Promise.resolve({ outcome: "not-applied" }));
      expect(report.aborted).toHaveLength(1);
      release();
      await pending.catch(() => undefined);
      expect(await restarted.inspect("q")).toMatchObject({ state: "aborted" });
      const log: string[] = [];
      expect(await restarted.execute({ idempotencyKey: "q", plan: plan(), fence: fence(), apply: casApply(log) })).toMatchObject({ status: "committed" });
    });

    it("quarantines an operation whose outcome cannot be established, and refuses its key", async () => {
      const crashing = journalOver(crashingStore(2));
      await expect(crashing.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply([]) })).rejects.toThrow();
      const restarted = journalOver(store);
      const report = await restarted.reconcile(() => Promise.resolve({ outcome: "indeterminate" }));
      expect(report.quarantined).toHaveLength(1);
      expect(await restarted.inspect("k")).toMatchObject({ state: "quarantined" });
      const log: string[] = [];
      const retry = await restarted.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply(log) });
      expect(retry).toMatchObject({ status: "refused", reason: "OPERATION_QUARANTINED" });
      expect(log).toHaveLength(0);
    });

    it("leaves a prepared record on a resource the caller does not own untouched", async () => {
      await expect(journalOver(crashingStore(2)).execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply([]) })).rejects.toThrow();
      const restarted = journalOver(store);
      const resource = fence().resource;
      const probed: string[] = [];
      const probe = (r: { fence: { resource: string } }): Promise<{ outcome: "indeterminate" }> => {
        probed.push(r.fence.resource);
        return Promise.resolve({ outcome: "indeterminate" });
      };
      expect(await restarted.reconcile(probe, { owns: (r) => r !== resource })).toEqual({ committed: [], aborted: [], quarantined: [], corrupt: [] });
      expect(probed).toEqual([]);
      expect(await restarted.inspect("k")).toMatchObject({ state: "prepared" });
      expect((await restarted.reconcile(probe, { owns: (r) => r === resource })).quarantined).toHaveLength(1);
      expect(probed).toEqual([resource]);
    });

    it("settles a record inside the caller's exclusion and leaves it when that cannot be entered", async () => {
      await expect(journalOver(crashingStore(2)).execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply([]) })).rejects.toThrow();
      const j = journalOver(store);
      const probe = (): Promise<{ outcome: "not-applied" }> => Promise.resolve({ outcome: "not-applied" });
      const busy = await j.reconcile(probe, { exclusive: () => Promise.reject(new Error("busy")) });
      expect(busy).toEqual({ committed: [], aborted: [], quarantined: [], corrupt: [], pending: [expect.stringMatching(/^mut_/)] });
      expect(await j.inspect("k")).toMatchObject({ state: "prepared" });
      const states: unknown[] = [];
      const done = await j.reconcile(probe, {
        exclusive: async (_record, settle) => {
          await settle();
          states.push((await j.inspect("k"))?.state);
        },
      });
      expect(done.aborted).toHaveLength(1);
      expect(states).toEqual(["aborted"]);
    });

    it("skips a record that was settled while it waited for the exclusion", async () => {
      await expect(journalOver(crashingStore(2)).execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply([]) })).rejects.toThrow();
      const j = journalOver(store);
      let probed = 0;
      const probe = (): Promise<{ outcome: "not-applied" }> => { probed += 1; return Promise.resolve({ outcome: "not-applied" }); };
      const report = await j.reconcile(probe, { exclusive: async (_record, settle) => { await j.reconcile(probe); await settle(); } });
      expect(probed).toBe(1);
      expect(report).toEqual({ committed: [], aborted: [], quarantined: [], corrupt: [] });
    });

    for (const [outcome, expected] of [
      ["applied", { status: "committed", result: { by: "recovery" } }],
      ["indeterminate", { status: "refused", reason: "OPERATION_QUARANTINED" }],
    ] as const) {
      it(`returns the settled record when recovery found it ${outcome} before the commit was recorded`, async () => {
        const slow: RecordStore = {
          ...store,
          read: store.read.bind(store),
          write: async (r, data, opts) => {
            if ((data as { state?: unknown }).state === "committed") {
              await journalOver(store).reconcile(() => Promise.resolve(outcome === "applied" ? { outcome, result: { by: "recovery" } } : { outcome }));
            }
            return store.write(r, data, opts);
          },
        };
        expect(await journalOver(slow).execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply([]) })).toMatchObject(expected);
      });
    }

    it("tells apply whether its operation is still prepared", async () => {
      const j = journalOver(store);
      const seen: boolean[] = [];
      const r = await j.execute({
        idempotencyKey: "k", plan: plan(), fence: fence(),
        apply: async (ctx) => {
          seen.push(await ctx.stillPrepared());
          await journalOver(store).reconcile(() => Promise.resolve({ outcome: "not-applied" }));
          seen.push(await ctx.stillPrepared());
          throw new Error("settled by recovery");
        },
      });
      expect(seen).toEqual([true, false]);
      expect(r).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    });

    it("quarantines when the probe throws, and leaves committed records alone", async () => {
      const j = journalOver(store);
      await j.execute({ idempotencyKey: "done", plan: plan(), fence: fence(), apply: casApply([]) });
      const crashing = journalOver(crashingStore(2));
      await expect(crashing.execute({ idempotencyKey: "k", plan: plan({ targets: ["hb_z/provider"] }), fence: { resource: "ws_abc", generation }, apply: casApply([]) })).rejects.toThrow();
      const report = await journalOver(store).reconcile(() => Promise.reject(new Error("probe failed")));
      expect(report.quarantined).toHaveLength(1);
      expect(await j.inspect("done")).toMatchObject({ state: "committed" });
    });

    it("moves a corrupt journal record aside and reports it instead of guessing", async () => {
      const j = journalOver(store);
      await j.execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply([]) });
      const dir = path.join(root, "home", "journal");
      const file = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
      if (file === undefined) throw new Error("no journal file");
      fs.writeFileSync(path.join(dir, file), "{corrupt", { mode: 0o600 });
      const report = await journalOver(store).reconcile(() => Promise.resolve({ outcome: "not-applied" }));
      expect(report.corrupt).toHaveLength(1);
      expect(fs.readdirSync(dir).some((n) => n.includes(".quarantine."))).toBe(true);
      const log: string[] = [];
      const again = await journalOver(store).execute({ idempotencyKey: "k", plan: plan(), fence: fence(), apply: casApply(log) });
      expect(again).toMatchObject({ status: "refused", reason: "OPERATION_QUARANTINED" });
      expect(log).toHaveLength(0);
    });
  });
});
