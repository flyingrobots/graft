import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, type VisibilityContext } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { buildArtifactEnvelope, type ExpectedArtifactContext } from "../../../src/cache/artifact-envelope.js";
import { createIncarnationCache, type CacheKind } from "../../../src/cache/incarnation-cache.js";
import { createCachePruner, type CachePruner, type PruneHooks } from "../../../src/cache/cache-prune.js";
import { buildOperationPlan, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";

const WS = generateTypedId("workspace");
const INC = generateTypedId("incarnation");
const INC_OTHER = generateTypedId("incarnation");
const T0 = new Date("2026-12-06T00:00:00.000Z");
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;

function visibility(): { viewId: string; context: VisibilityContext } {
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const viewId = views.define(WS, { root: "", include: ["**/*"], exclude: [] });
  const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
  capabilities.attach(g.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [viewId] }, actions: ["status"] });
  const r = views.open(g.credential, viewId);
  if (!r.ok) throw new Error("open failed");
  return { viewId, context: r.visibilityContext };
}

describe("exact cache prune", () => {
  let tmp: string;
  let home: string;
  let ctx: ExpectedArtifactContext;
  let seq = 0;

  const dirOf = (kind: CacheKind, inc = INC): string =>
    path.join(home, "workspaces", WS, "incarnations", inc, "cache", kind);
  const listing = (kind: CacheKind): string[] =>
    (fs.existsSync(dirOf(kind)) ? fs.readdirSync(dirOf(kind)) : []).filter((n) => n.endsWith(".json")).sort();

  async function seed(kind: CacheKind = "outlines"): Promise<string> {
    seq += 1;
    const env = buildArtifactEnvelope({
      workspaceId: ctx.workspaceId, incarnationId: ctx.incarnationId, workspaceViewId: ctx.workspaceViewId,
      visibilityContext: ctx.visibilityContext,
      inputs: [{ workspaceRelativePath: `docs/f${String(seq)}.md`, snapshot: SNAPSHOT }], transform: TRANSFORM,
    });
    expect(await createIncarnationCache({ root: home }).put(ctx, kind, env, { n: seq })).toEqual({ status: "created" });
    return env.artifactId;
  }

  function pruner(extra: { journalStore?: RecordStore; hooks?: PruneHooks; now?: () => Date } = {}): CachePruner {
    return createCachePruner({ root: home, now: extra.now ?? (() => T0), ...extra });
  }

  async function plan(p: CachePruner, select: { kinds?: CacheKind[]; artifactIds?: string[] } = {}): Promise<OperationPlan> {
    const r = await p.plan({ workspaceId: WS, incarnationId: INC, select });
    if (r.status !== "planned") throw new Error(`plan refused: ${r.reason}`);
    return r.plan;
  }

  function crashingStore(failFromWrite: number): RecordStore {
    const base = createRecordStore({ root: home });
    let n = 0;
    return {
      ...base,
      read: base.read.bind(base),
      write: (rel, data, opts) => {
        n += 1;
        if (n >= failFromWrite) return Promise.reject(new Error("simulated crash"));
        return base.write(rel, data, opts);
      },
    };
  }

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g56-")));
    home = path.join(tmp, "home");
    const records = createIncarnationRecords({ root: home });
    for (const id of [INC, INC_OTHER]) {
      await records.create({
        schemaVersion: 1, workspaceId: WS, incarnationId: id, incarnationStatus: "confirmed",
        evidence: { canonicalRoot: "/work/graft" }, createdAt: T0.toISOString(), updatedAt: T0.toISOString(),
      });
    }
    const v = visibility();
    ctx = { workspaceId: WS, incarnationId: INC, workspaceViewId: v.viewId, visibilityContext: v.context, transform: TRANSFORM };
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("plan", () => {
    it("mutates nothing and names exactly the selected artifacts as targets", async () => {
      const a = await seed("outlines");
      const b = await seed("maps");
      await seed("documents");
      const before = [listing("outlines"), listing("maps"), listing("documents")];
      const p = await plan(pruner(), { kinds: ["outlines", "maps"] });
      expect(p.operation).toBe("prune");
      expect(p.effects.targets).toEqual([`cache/maps/${b}`, `cache/outlines/${a}`].sort());
      expect(p.effects.writeTargets).toEqual(p.effects.targets);
      expect(p.effects.targetRepoMutation).toBe(false);
      expect([listing("outlines"), listing("maps"), listing("documents")]).toEqual(before);
      expect(fs.existsSync(path.join(dirOf("outlines"), "..", "prune-fence.json"))).toBe(false);
    });

    it("refuses an empty selection and an unattachable incarnation", async () => {
      expect(await pruner().plan({ workspaceId: WS, incarnationId: INC, select: {} })).toMatchObject({ status: "refused", reason: "EMPTY_TARGET_SET" });
      await createIncarnationRecords({ root: home }).transition(WS, INC, "suspect", { expectedGeneration: 1, reason: "moved" });
      expect(await pruner().plan({ workspaceId: WS, incarnationId: INC, select: {} })).toMatchObject({ status: "refused", reason: "incarnation-not-attachable" });
    });

    it("rejects unknown kinds and non-string ids", async () => {
      await expect(pruner().plan({ workspaceId: WS, incarnationId: INC, select: { kinds: ["bogus" as CacheKind] } })).rejects.toThrow(RangeError);
      await expect(pruner().plan({ workspaceId: 7 as unknown as string, incarnationId: INC, select: {} })).rejects.toThrow(TypeError);
      await expect(pruner().plan({ workspaceId: WS, incarnationId: INC, select: { artifactIds: [5 as unknown as string] } })).rejects.toThrow(TypeError);
    });

    it("excludes a quarantined artifact from the plan and reports it", async () => {
      const good = await seed();
      const bad = await seed();
      fs.writeFileSync(path.join(dirOf("outlines"), `${bad}.json`), "{not json");
      const r = await pruner().plan({ workspaceId: WS, incarnationId: INC, select: {} });
      if (r.status !== "planned") throw new Error("expected planned");
      expect(r.plan.effects.targets).toEqual([`cache/outlines/${good}`]);
      expect(r.quarantined).toEqual([`cache/outlines/${bad}`]);
    });

    it("reports a record whose envelope names another artifact id instead of planning it", async () => {
      const a = await seed();
      const b = await seed();
      fs.copyFileSync(path.join(dirOf("outlines"), `${a}.json`), path.join(dirOf("outlines"), `${b}.json`));
      const r = await pruner().plan({ workspaceId: WS, incarnationId: INC, select: {} });
      if (r.status !== "planned") throw new Error("expected planned");
      expect(r.plan.effects.targets).toEqual([`cache/outlines/${a}`]);
      expect(r.quarantined).toEqual([`cache/outlines/${b}`]);
    });
  });

  describe("commit", () => {
    it("deletes exactly the reviewed set and leaves an artifact that appeared after planning", async () => {
      const a = await seed("outlines");
      const b = await seed("documents");
      const p = pruner();
      const reviewed = await plan(p);
      const late = await seed("outlines");
      const r = await p.commit({ plan: reviewed, idempotencyKey: "k1" });
      expect(r).toEqual({ status: "committed", replayed: false, deleted: [`cache/documents/${b}`, `cache/outlines/${a}`].sort(), failed: [] });
      expect(listing("outlines")).toEqual([`${late}.json`]);
      expect(listing("documents")).toEqual([]);
    });

    it("never touches another incarnation's cache", async () => {
      await seed();
      const p = pruner();
      const reviewed = await plan(p);
      const otherDir = dirOf("outlines", INC_OTHER);
      fs.mkdirSync(otherDir, { recursive: true });
      fs.writeFileSync(path.join(otherDir, "keep.json"), "{}");
      await p.commit({ plan: reviewed, idempotencyKey: "k" });
      expect(fs.readdirSync(otherDir)).toEqual(["keep.json"]);
    });

    it("replays a retried commit without deleting again or duplicating state", async () => {
      await seed();
      let removals = 0;
      const p = pruner({ hooks: { beforeRemove: () => { removals += 1; } } });
      const reviewed = await plan(p);
      const first = await p.commit({ plan: reviewed, idempotencyKey: "k" });
      const again = await p.commit({ plan: reviewed, idempotencyKey: "k" });
      expect(again).toMatchObject({ status: "committed", replayed: true, deleted: first.status === "committed" ? first.deleted : [] });
      expect(removals).toBe(1);
      const fence = JSON.parse(fs.readFileSync(path.join(dirOf("outlines"), "..", "prune-fence.json"), "utf8")) as { generation: number };
      expect(fence.generation).toBe(1);
    });

    it("refuses reuse of a key for a different plan", async () => {
      await seed();
      const p = pruner();
      await p.commit({ plan: await plan(p), idempotencyKey: "k" });
      await seed();
      const second = pruner({ now: () => new Date(T0.getTime() + 1000) });
      const other = await plan(second);
      expect(await second.commit({ plan: other, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "IDEMPOTENCY_KEY_REUSED" });
    });

    it("refuses a target that vanished since planning and deletes nothing", async () => {
      const a = await seed();
      const b = await seed();
      const p = pruner();
      const reviewed = await plan(p);
      fs.rmSync(path.join(dirOf("outlines"), `${b}.json`));
      expect(await p.commit({ plan: reviewed, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE", changed: ["precondition:generations", "targets"] });
      expect(listing("outlines")).toEqual([`${a}.json`]);
    });

    it("refuses an artifact replaced after planning (generation moved)", async () => {
      const a = await seed();
      const p = pruner();
      const reviewed = await plan(p);
      const rel = `workspaces/${WS}/incarnations/${INC}/cache/outlines/${a}.json`;
      const store = createRecordStore({ root: home });
      const cur = await store.read(rel, (v): v is unknown => true);
      if (cur.status !== "ok") throw new Error("seed missing");
      await store.write(rel, cur.data, { expectedGeneration: cur.generation });
      expect(await p.commit({ plan: reviewed, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      expect(listing("outlines")).toEqual([`${a}.json`]);
    });

    it("refuses an expired plan, a lost incarnation and a rival plan whose fence moved", async () => {
      await seed();
      const p = pruner();
      const reviewed = await plan(p);
      const late = pruner({ now: () => new Date(reviewed.expiresAt) });
      expect(await late.commit({ plan: reviewed, idempotencyKey: "e" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });

      const rival = await plan(pruner({ now: () => new Date(T0.getTime() + 5) }));
      expect(await p.commit({ plan: reviewed, idempotencyKey: "a" })).toMatchObject({ status: "committed" });
      expect(await p.commit({ plan: rival, idempotencyKey: "b" })).toMatchObject({ status: "refused", reason: "FENCE_STALE" });
    });

    it("refuses a plan that is not a prune of this store", async () => {
      await seed();
      const p = pruner();
      const good = await plan(p);
      const T = "cache/outlines/art_00000000000000000000000000000000";
      const mk = (over: Record<string, unknown>): OperationPlan => {
        const r = buildOperationPlan({
          operation: "prune", workspaceId: WS, incarnationId: INC, createdAt: T0.toISOString(), expiresAt: "2026-12-06T01:00:00.000Z",
          preconditions: { incarnationAttachable: true, fenceGeneration: 0, generations: { [T]: 1 } },
          effects: { targets: [T], writeTargets: [T], targetRepoMutation: false, retainedArtifacts: [] },
          residualRecords: [], approval: {}, ...over,
        });
        if (!r.ok) throw new Error(r.reason);
        return r.plan;
      };
      // The control: the same shape is accepted past the shape check (it is then stale, not malformed).
      expect(await p.commit({ plan: mk({}), idempotencyKey: "ctl" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      for (const bad of [
        mk({ operation: "track" }),
        mk({ workspaceId: "ws_abc" }),
        mk({ effects: { targets: ["../../escape"], writeTargets: ["../../escape"], targetRepoMutation: false, retainedArtifacts: [] } }),
        mk({ effects: { targets: [T], writeTargets: [T], targetRepoMutation: true, retainedArtifacts: [] } }),
        mk({ effects: { targets: [T], writeTargets: [], targetRepoMutation: false, retainedArtifacts: [] } }),
        mk({ preconditions: {} }),
        mk({ preconditions: { incarnationAttachable: true, fenceGeneration: 0, generations: {} } }),
      ]) {
        expect(await p.commit({ plan: bad, idempotencyKey: "x" })).toMatchObject({ status: "refused", reason: "PLAN_NOT_CACHE_PRUNE" });
      }
      expect(listing("outlines")).toHaveLength(1);
      expect(good.effects.targets).toHaveLength(1);
    });

    it("fails closed when the fence record is quarantined or names another incarnation", async () => {
      await seed();
      const p = pruner();
      const reviewed = await plan(p);
      const fencePath = path.join(dirOf("outlines"), "..", "prune-fence.json");
      fs.writeFileSync(fencePath, JSON.stringify({
        schemaVersion: 1, generation: 1,
        data: { workspaceId: WS, incarnationId: INC_OTHER, lastOperationId: "mut_x" },
      }), { mode: 0o600 });
      expect(await p.commit({ plan: reviewed, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "FENCE_UNREADABLE" });
      expect(listing("outlines")).toHaveLength(1);
      // The bad record was moved aside; a missing fence with a quarantined copy must not read as fresh.
      expect(fs.existsSync(fencePath)).toBe(false);
      expect(await p.commit({ plan: reviewed, idempotencyKey: "k2" })).toMatchObject({ status: "refused", reason: "FENCE_UNREADABLE" });
      expect(listing("outlines")).toHaveLength(1);
    });

    it("reports individual removal failures as partial and spends the plan", async () => {
      const a = await seed();
      const b = await seed();
      const p = pruner({ hooks: { beforeRemove: (target) => { if (target.endsWith(b)) throw new Error("disk"); } } });
      const reviewed = await plan(p);
      const r = await p.commit({ plan: reviewed, idempotencyKey: "k" });
      expect(r).toEqual({ status: "partial", replayed: false, deleted: [`cache/outlines/${a}`], failed: [`cache/outlines/${b}`] });
      expect(listing("outlines")).toEqual([`${b}.json`]);
    });
  });

  describe("removal races after the recheck", () => {
    it("reports an artifact rewritten between recheck and removal as failed and keeps it", async () => {
      const a = await seed();
      const rel = `workspaces/${WS}/incarnations/${INC}/cache/outlines/${a}.json`;
      const store = createRecordStore({ root: home });
      const p = pruner({
        hooks: {
          beforeRemove: async () => {
            const cur = await store.read(rel, (v): v is unknown => true);
            if (cur.status !== "ok") throw new Error("missing");
            await store.write(rel, cur.data, { expectedGeneration: cur.generation });
          },
        },
      });
      const reviewed = await plan(p);
      // beforeRemove failing is also a failure, so assert the artifact survived for the right reason.
      const r = await p.commit({ plan: reviewed, idempotencyKey: "k" });
      expect(r).toMatchObject({ status: "partial", deleted: [], failed: [`cache/outlines/${a}`] });
      expect(listing("outlines")).toEqual([`${a}.json`]);
      expect((await store.read(rel, (v): v is unknown => true))).toMatchObject({ status: "ok", generation: 2 });
    });

    it("counts an artifact removed by someone else between recheck and removal as deleted", async () => {
      const a = await seed();
      const p = pruner({ hooks: { beforeRemove: () => { fs.rmSync(path.join(dirOf("outlines"), `${a}.json`)); } } });
      const reviewed = await plan(p);
      expect(await p.commit({ plan: reviewed, idempotencyKey: "k" })).toEqual({ status: "committed", replayed: false, deleted: [`cache/outlines/${a}`], failed: [] });
    });
  });

  describe("concurrency", () => {
    it("lets two concurrent commits of one key delete once", async () => {
      await seed();
      await seed();
      let removals = 0;
      const p = pruner({ hooks: { beforeRemove: () => { removals += 1; } } });
      const reviewed = await plan(p);
      const results = await Promise.all([p.commit({ plan: reviewed, idempotencyKey: "k" }), p.commit({ plan: reviewed, idempotencyKey: "k" })]);
      expect(removals).toBe(2);
      expect(results.filter((r) => r.status === "committed" && !r.replayed)).toHaveLength(1);
      expect(listing("outlines")).toEqual([]);
    });

    it("refuses a same-key commit and a rival plan while the first commit is mid-delete", async () => {
      const a = await seed();
      let entered!: () => void;
      let release!: () => void;
      const inside = new Promise<void>((r) => { entered = r; });
      const gate = new Promise<void>((r) => { release = r; });
      const p = pruner({ hooks: { afterFenceBump: async () => { entered(); await gate; } } });
      const reviewed = await plan(p);
      const rival = await plan(pruner({ now: () => new Date(T0.getTime() + 9) }));
      const first = p.commit({ plan: reviewed, idempotencyKey: "k" });
      await inside;
      const quiet = pruner();
      expect(await quiet.commit({ plan: reviewed, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "IN_PROGRESS" });
      expect(await quiet.commit({ plan: rival, idempotencyKey: "other" })).toMatchObject({ status: "refused", reason: "FENCE_STALE" });
      expect(listing("outlines")).toEqual([`${a}.json`]);
      release();
      expect(await first).toMatchObject({ status: "committed", deleted: [`cache/outlines/${a}`] });
      expect(listing("outlines")).toEqual([]);
    });
  });

  describe("restart", () => {
    it("rolls a crash after the fence bump forward to exactly the reviewed set", async () => {
      const a = await seed();
      const b = await seed();
      const late = await seed();
      void late;
      const crashing = pruner({
        journalStore: crashingStore(2),
        hooks: { afterRemove: () => { throw new Error("simulated crash"); } },
      });
      const reviewed = await plan(crashing, { artifactIds: [a, b] });
      await expect(crashing.commit({ plan: reviewed, idempotencyKey: "k" })).rejects.toThrow("simulated crash");

      const restarted = pruner();
      const report = await restarted.reconcile();
      expect(report.committed).toHaveLength(1);
      expect(report.quarantined).toEqual([]);
      expect(listing("outlines")).toEqual([`${late}.json`]);
      expect(await restarted.commit({ plan: reviewed, idempotencyKey: "k" })).toMatchObject({ status: "committed", replayed: true });
    });

    it("aborts a crash before the fence bump and lets the same plan commit afterwards", async () => {
      const a = await seed();
      const crashing = pruner({
        journalStore: crashingStore(2),
        hooks: { beforeFenceBump: () => { throw new Error("simulated crash"); } },
      });
      const reviewed = await plan(crashing);
      await expect(crashing.commit({ plan: reviewed, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      expect(listing("outlines")).toEqual([`${a}.json`]);
      const restarted = pruner();
      expect((await restarted.reconcile()).aborted).toHaveLength(1);
      expect(await restarted.commit({ plan: reviewed, idempotencyKey: "k" })).toMatchObject({ status: "committed", replayed: false });
      expect(listing("outlines")).toEqual([]);
    });

    it("quarantines when another operation advanced the fence and refuses the key afterwards", async () => {
      await seed();
      const crashing = pruner({
        journalStore: crashingStore(2),
        hooks: { afterFenceBump: () => { throw new Error("simulated crash"); } },
      });
      const reviewed = await plan(crashing);
      await expect(crashing.commit({ plan: reviewed, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      // A foreign writer moves the fence record: the bump is no longer provably ours.
      const store = createRecordStore({ root: home });
      const rel = `workspaces/${WS}/incarnations/${INC}/cache/prune-fence.json`;
      await store.write(rel, { workspaceId: WS, incarnationId: INC, lastOperationId: "mut_foreign" }, { expectedGeneration: 1 });
      const restarted = pruner();
      expect((await restarted.reconcile()).quarantined).toHaveLength(1);
      expect(await restarted.commit({ plan: reviewed, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_QUARANTINED" });
      expect(listing("outlines")).toHaveLength(1);
    });
  });
});
