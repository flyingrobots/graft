import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildArtifactEnvelope, type ExpectedArtifactContext } from "../../../src/cache/artifact-envelope.js";
import { createCachePruner, type CachePruner, type PruneHooks } from "../../../src/cache/cache-prune.js";
import { createIncarnationCache } from "../../../src/cache/incarnation-cache.js";
import { createPruneExecutor } from "../../../src/cache/prune-executor.js";
import { buildOperationPlan, type OperationKind, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createApprovalAdapter, issueApprovalToken } from "../../../src/mcp/approval-adapter.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import {
  createOperationCommitEngine,
  SPECIALIZED_COMMANDS,
  type ExecutorInput,
  type ExecutorOutcome,
  type OperationCommitEngine,
  type OperationExecutor,
} from "../../../src/mcp/operation-commit.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";

const T0 = new Date("2026-12-06T00:00:00.000Z");
const KEY = Buffer.alloc(32, 5);
const AUDIENCE = "graft-daemon";
const SCOPE = "test_scope";

function makePlan(operation: string, over: { targets?: string[]; expiresAt?: string } = {}): OperationPlan {
  const targets = over.targets ?? ["t/one"];
  const r = buildOperationPlan({
    operation,
    workspaceId: "ws_a",
    incarnationId: "wi_a",
    createdAt: "2026-12-05T23:00:00.000Z",
    expiresAt: over.expiresAt ?? "2026-12-06T01:00:00.000Z",
    preconditions: { n: 1 },
    effects: { targets, writeTargets: targets, targetRepoMutation: false, retainedArtifacts: [] },
    residualRecords: [{ kind: "k", retentionDays: 1, containsAbsolutePaths: false }],
    approval: { scope: SCOPE, audience: AUDIENCE },
  });
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

const tokenFor = (p: OperationPlan, scope = SCOPE): string => issueApprovalToken(KEY, {
  planDigest: p.planDigest, operation: p.operation, workspaceId: p.workspaceId, incarnationId: p.incarnationId,
  scope, audience: AUDIENCE, issuedAt: "2026-12-05T23:30:00.000Z", expiresAt: "2026-12-06T00:30:00.000Z",
});

/** Records every call; idempotent by key like the real journal. */
function recordingExecutor(): OperationExecutor & { calls: ExecutorInput[]; throwOnce: boolean } {
  const done = new Map<string, unknown>();
  const self = {
    calls: [] as ExecutorInput[],
    throwOnce: false,
    commit(input: ExecutorInput): Promise<ExecutorOutcome> {
      self.calls.push(input);
      if (self.throwOnce) {
        self.throwOnce = false;
        return Promise.reject(new Error("simulated crash"));
      }
      const prior = done.has(input.idempotencyKey);
      done.set(input.idempotencyKey, true);
      return Promise.resolve({ status: "committed", replayed: prior, result: { ok: true } });
    },
  };
  return self;
}

describe("operation commit engine", () => {
  let tmp: string;
  let store: RecordStore;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g57-")));
    store = createRecordStore({ root: path.join(tmp, "home") });
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const engineWith = (executors: Partial<Record<OperationKind, OperationExecutor>>, s: RecordStore = store): OperationCommitEngine =>
    createOperationCommitEngine({
      store: s,
      approvals: createApprovalAdapter({ store: s, key: KEY, audience: AUDIENCE, now: () => T0 }),
      now: () => T0,
      executors,
    });

  async function submitted(engine: OperationCommitEngine, operation: string): Promise<OperationPlan> {
    const p = makePlan(operation);
    expect(await engine.submitPlan(p)).toEqual({ ok: true, planId: p.planId });
    return p;
  }

  describe("planless and malformed calls", () => {
    it("refuses a call without a plan or a token before any executor runs", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = await submitted(engine, "prune");
      for (const req of [{}, { planId: p.planId }, { approvalToken: tokenFor(p) }, { planId: "", approvalToken: "x" }, null, undefined, [], "x"]) {
        expect(await engine.commit(req)).toMatchObject({ status: "refused", reason: "PLANLESS_MUTATION" });
        expect(await engine.commitSpecialized("workspace_prune", req)).toMatchObject({ status: "refused", reason: "PLANLESS_MUTATION" });
      }
      expect(exec.calls).toHaveLength(0);
    });

    it("refuses unknown, inherited, non-string and accessor fields", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = await submitted(engine, "prune");
      const token = tokenFor(p);
      const inherited = Object.create({ planId: p.planId, approvalToken: token }) as unknown;
      const accessor = { approvalToken: token } as Record<string, unknown>;
      Object.defineProperty(accessor, "planId", { get: () => p.planId, enumerable: true });
      const bad: unknown[] = [
        { planId: p.planId, approvalToken: token, extra: 1 },
        { planId: 5, approvalToken: token },
        { planId: p.planId, approvalToken: 7 },
        { planId: p.planId, approvalToken: null },
        accessor,
        { planId: p.planId, approvalToken: token, [Symbol("s")]: 1 },
      ];
      for (const req of [...bad, inherited]) expect(await engine.commit(req)).toMatchObject({ status: "refused", reason: "MALFORMED_REQUEST" });
      expect(exec.calls).toHaveLength(0);
    });

    it("refuses an unknown plan ID and an unknown command", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = makePlan("prune");
      expect(await engine.commit({ planId: p.planId, approvalToken: tokenFor(p) })).toMatchObject({ reason: "PLAN_NOT_FOUND" });
      expect(await engine.commit({ planId: "not-an-id", approvalToken: "x" })).toMatchObject({ reason: "PLAN_NOT_FOUND" });
      await engine.submitPlan(p);
      for (const tool of ["workspace_commit_operation", "workspace_status", "constructor", "__proto__", 5, undefined]) {
        expect(await engine.commitSpecialized(tool, { planId: p.planId, approvalToken: tokenFor(p) })).toMatchObject({ reason: "UNKNOWN_COMMAND" });
      }
      expect(exec.calls).toHaveLength(0);
    });
  });

  describe("aliases share the commit path", () => {
    it("maps every specialized command to exactly one operation kind", () => {
      expect([...SPECIALIZED_COMMANDS.entries()].sort()).toEqual([
        ["workspace_exclude", "exclude"], ["workspace_forget", "forget"], ["workspace_include", "include"],
        ["workspace_prune", "prune"], ["workspace_purge_history", "purge-history"], ["workspace_relink", "relink"],
        ["workspace_track", "track"],
      ]);
    });

    it("runs the same executor with the same input for an alias and for the generic commit", async () => {
      const viaGeneric = recordingExecutor();
      const viaAlias = recordingExecutor();
      const g = engineWith({ forget: viaGeneric });
      const a = engineWith({ forget: viaAlias }, createRecordStore({ root: path.join(tmp, "other") }));
      const pg = await submitted(g, "forget");
      await submitted(a, "forget");
      const rg = await g.commit({ planId: pg.planId, approvalToken: tokenFor(pg) });
      const ra = await a.commitSpecialized("workspace_forget", { planId: pg.planId, approvalToken: tokenFor(pg) });
      expect(rg).toEqual(ra);
      expect(viaGeneric.calls).toEqual(viaAlias.calls);
      expect(viaAlias.calls).toHaveLength(1);
      expect(viaAlias.calls[0]?.idempotencyKey).toBe(`op/${pg.planId}`);
    });

    it("refuses a plan of another operation without consuming its token", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec, forget: recordingExecutor() });
      const p = await submitted(engine, "prune");
      const token = tokenFor(p);
      expect(await engine.commitSpecialized("workspace_forget", { planId: p.planId, approvalToken: token })).toMatchObject({ reason: "ALIAS_OPERATION_MISMATCH" });
      expect(exec.calls).toHaveLength(0);
      expect(await engine.commitSpecialized("workspace_prune", { planId: p.planId, approvalToken: token })).toMatchObject({ status: "committed" });
    });

    it("has no fallback for an operation without an executor and does not consume the token", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = await submitted(engine, "purge-history");
      const token = tokenFor(p);
      expect(await engine.commitSpecialized("workspace_purge_history", { planId: p.planId, approvalToken: token })).toMatchObject({ reason: "NO_EXECUTOR" });
      const later = engineWith({ "purge-history": exec });
      expect(await later.commit({ planId: p.planId, approvalToken: token })).toMatchObject({ status: "committed" });
    });
  });

  describe("approval", () => {
    it("refuses a bad, mismatched, expired or foreign token with no executor call", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = await submitted(engine, "prune");
      const other = makePlan("prune", { targets: ["t/two"] });
      expect(await engine.commit({ planId: p.planId, approvalToken: "garbage" })).toMatchObject({ reason: "APPROVAL_MALFORMED" });
      expect(await engine.commit({ planId: p.planId, approvalToken: tokenFor(other) })).toMatchObject({ reason: "APPROVAL_MISMATCH" });
      expect(await engine.commit({ planId: p.planId, approvalToken: tokenFor(p, "other_scope") })).toMatchObject({ reason: "APPROVAL_MISMATCH" });
      expect(exec.calls).toHaveLength(0);
    });

    it("refuses an expired plan", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = makePlan("prune", { expiresAt: "2026-12-06T00:00:00.001Z" });
      await engine.submitPlan(p);
      const late = createOperationCommitEngine({
        store, now: () => new Date("2026-12-06T00:00:01.000Z"), executors: { prune: exec },
        approvals: createApprovalAdapter({ store, key: KEY, audience: AUDIENCE, now: () => new Date("2026-12-06T00:00:01.000Z") }),
      });
      expect(await late.commit({ planId: p.planId, approvalToken: tokenFor(p) })).toMatchObject({ reason: "OPERATION_PLAN_STALE" });
      expect(exec.calls).toHaveLength(0);
    });

    it("lets a token authorize one plan once: a second plan cannot reuse it", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = await submitted(engine, "prune");
      const token = tokenFor(p);
      expect(await engine.commit({ planId: p.planId, approvalToken: token })).toMatchObject({ status: "committed", replayed: false });
      const q = await submitted(engine, "prune").catch(() => p);
      expect(q.planId).toBe(p.planId);
      const r = makePlan("prune", { targets: ["t/other"] });
      await engine.submitPlan(r);
      expect(await engine.commit({ planId: r.planId, approvalToken: token })).toMatchObject({ reason: "APPROVAL_MISMATCH" });
    });
  });

  describe("retry and restart", () => {
    it("replays a retry without a second approval or a second effect", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = await submitted(engine, "prune");
      const token = tokenFor(p);
      const first = await engine.commit({ planId: p.planId, approvalToken: token });
      const retry = await engine.commit({ planId: p.planId, approvalToken: token });
      expect(first).toMatchObject({ status: "committed", replayed: false });
      expect(retry).toMatchObject({ status: "committed", replayed: true });
      expect(new Set(exec.calls.map((c) => c.idempotencyKey)).size).toBe(1);
    });

    it("finishes after a crash between approval and execution on a new engine, without a new token", async () => {
      const crashing = recordingExecutor();
      crashing.throwOnce = true;
      const first = engineWith({ prune: crashing });
      const p = await submitted(first, "prune");
      const token = tokenFor(p);
      await expect(first.commit({ planId: p.planId, approvalToken: token })).rejects.toThrow("simulated crash");
      const survivor = recordingExecutor();
      const restarted = engineWith({ prune: survivor }, createRecordStore({ root: path.join(tmp, "home") }));
      expect(await restarted.commit({ planId: p.planId, approvalToken: token })).toMatchObject({ status: "committed" });
      expect(survivor.calls).toHaveLength(1);
    });

    it("hands reconcile to each executor", async () => {
      const seen: string[] = [];
      const engine = engineWith({ prune: { commit: () => Promise.reject(new Error("x")), reconcile: () => { seen.push("prune"); return Promise.resolve({ r: 1 }); } } });
      expect(await engine.reconcile()).toEqual([{ operation: "prune", report: { r: 1 } }]);
      expect(seen).toEqual(["prune"]);
    });
  });

  describe("plan and claim records", () => {
    it("admits a plan as a copy: later caller mutation changes nothing, an accessor is refused", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = makePlan("prune");
      const mutable = JSON.parse(JSON.stringify(p)) as { effects: { targets: string[] } };
      expect(await engine.submitPlan(mutable)).toMatchObject({ ok: true });
      mutable.effects.targets.push("t/injected");
      await engine.commit({ planId: p.planId, approvalToken: tokenFor(p) });
      expect(exec.calls[0]?.plan.effects.targets).toEqual(["t/one"]);

      const withAccessor = JSON.parse(JSON.stringify(makePlan("prune", { targets: ["t/x"] }))) as Record<string, unknown>;
      Object.defineProperty(withAccessor, "approval", { get: () => ({ scope: SCOPE, audience: AUDIENCE }), enumerable: true });
      expect(await engine.submitPlan(withAccessor)).toMatchObject({ ok: false, reason: "MALFORMED_PLAN" });
    });

    it("refuses a tampered plan, an unknown field and a non-plan", async () => {
      const engine = engineWith({ prune: recordingExecutor() });
      const p = makePlan("prune");
      const tampered = { ...JSON.parse(JSON.stringify(p)) as object, effects: { ...p.effects, targets: ["t/evil"], writeTargets: ["t/evil"] } };
      expect(await engine.submitPlan(tampered)).toMatchObject({ ok: false });
      expect(await engine.submitPlan({ ...JSON.parse(JSON.stringify(p)) as object, extra: 1 })).toMatchObject({ ok: false });
      expect(await engine.submitPlan(null)).toMatchObject({ ok: false });
      expect(await engine.submitPlan(Object.create(p) as unknown)).toMatchObject({ ok: false });
    });

    it("resubmitting an identical plan is a no-op", async () => {
      const engine = engineWith({ prune: recordingExecutor() });
      const p = makePlan("prune");
      expect(await engine.submitPlan(p)).toEqual({ ok: true, planId: p.planId });
      expect(await engine.submitPlan(p)).toEqual({ ok: true, planId: p.planId });
    });

    it("fails closed on a plan record stored under another plan's key", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const a = makePlan("prune");
      const b = makePlan("prune", { targets: ["t/two"] });
      await store.write(`plans/${a.planId}.json`, b, { expectedGeneration: 0 });
      expect(await engine.commit({ planId: a.planId, approvalToken: tokenFor(b) })).toMatchObject({ reason: "PLAN_UNREADABLE" });
      expect(exec.calls).toHaveLength(0);
    });

    it("fails closed on a quarantined plan and a quarantined claim, never reading them as absent", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const p = await submitted(engine, "prune");
      await store.quarantine(`plans/${p.planId}.json`, "test");
      expect(await engine.commit({ planId: p.planId, approvalToken: tokenFor(p) })).toMatchObject({ reason: "PLAN_UNREADABLE" });
      expect(await engine.submitPlan(p)).toMatchObject({ ok: false, reason: "PLAN_UNREADABLE" });

      const q = makePlan("prune", { targets: ["t/q"] });
      await engine.submitPlan(q);
      expect(await engine.commit({ planId: q.planId, approvalToken: tokenFor(q) })).toMatchObject({ status: "committed" });
      await store.quarantine(`commit-claims/${q.planId}.json`, "test");
      const consumed = (await store.listNames("approvals")).length;
      expect(await engine.commit({ planId: q.planId, approvalToken: tokenFor(q) })).toMatchObject({ reason: "CLAIM_UNREADABLE" });
      expect((await store.listNames("approvals")).length).toBe(consumed);
    });

    it("quarantines a claim whose plan ID or digest does not match its key", async () => {
      const exec = recordingExecutor();
      const engine = engineWith({ prune: exec });
      const a = await submitted(engine, "prune");
      const b = makePlan("prune", { targets: ["t/two"] });
      await store.write(`commit-claims/${a.planId}.json`, {
        planId: b.planId, planDigest: b.planDigest, approvalId: "a".repeat(32), claimedAt: T0.toISOString(),
      }, { expectedGeneration: 0 });
      expect(await engine.commit({ planId: a.planId, approvalToken: tokenFor(a) })).toMatchObject({ reason: "CLAIM_UNREADABLE" });
      expect(exec.calls).toHaveLength(0);
    });
  });

  describe("end to end with the exact cache pruner", () => {
    const WS = generateTypedId("workspace");
    const INC = generateTypedId("incarnation");
    let home: string;
    let ctx: ExpectedArtifactContext;
    let seq = 0;
    const SNAP = { fileIdentity: "d:i", size: 1, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;
    const outlines = (): string[] => {
      const dir = path.join(home, "workspaces", WS, "incarnations", INC, "cache", "outlines");
      return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => n.endsWith(".json")).sort();
    };

    beforeEach(async () => {
      home = path.join(tmp, "e2e");
      await createIncarnationRecords({ root: home }).create({
        schemaVersion: 1, workspaceId: WS, incarnationId: INC, incarnationStatus: "confirmed",
        evidence: { canonicalRoot: "/work/graft" }, createdAt: T0.toISOString(), updatedAt: T0.toISOString(),
      });
      const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
      const caps = new ResourceCapabilityStore(sessions);
      const views = new WorkspaceViewRegistry(sessions, caps);
      const viewId = views.define(WS, { root: "", include: ["**/*"], exclude: [] });
      const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
      caps.attach(g.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [viewId] }, actions: ["status"] });
      const opened = views.open(g.credential, viewId);
      if (!opened.ok) throw new Error("open failed");
      ctx = { workspaceId: WS, incarnationId: INC, workspaceViewId: viewId, visibilityContext: opened.visibilityContext, transform: { name: "t", version: "1" } };
    });

    async function seed(): Promise<string> {
      seq += 1;
      const env = buildArtifactEnvelope({
        workspaceId: WS, incarnationId: INC, workspaceViewId: ctx.workspaceViewId, visibilityContext: ctx.visibilityContext,
        inputs: [{ workspaceRelativePath: `docs/f${String(seq)}.md`, snapshot: SNAP }], transform: ctx.transform,
      });
      await createIncarnationCache({ root: home }).put(ctx, "outlines", env, { n: seq });
      return env.artifactId;
    }

    const wire = (hooks?: PruneHooks): { pruner: CachePruner; engine: OperationCommitEngine; es: RecordStore } => {
      const pruner = createCachePruner({ root: home, now: () => T0, ...(hooks === undefined ? {} : { hooks }) });
      const es = createRecordStore({ root: path.join(home, "engine") });
      return { pruner, es, engine: engineWith({ prune: createPruneExecutor(pruner) }, es) };
    };

    async function planned(pruner: CachePruner): Promise<OperationPlan> {
      const r = await pruner.plan({ workspaceId: WS, incarnationId: INC, select: {} });
      if (r.status !== "planned") throw new Error("not planned");
      return r.plan;
    }

    it("deletes exactly the reviewed set through the alias, once, and an artifact added later survives", async () => {
      const a = await seed();
      const { pruner, engine } = wire();
      const reviewed = await planned(pruner);
      await engine.submitPlan(reviewed);
      const late = await seed();
      const token = tokenFor(reviewed, "workspace_prune");
      const first = await engine.commitSpecialized("workspace_prune", { planId: reviewed.planId, approvalToken: token });
      expect(first).toMatchObject({ status: "committed", replayed: false, result: { status: "committed", deleted: [`cache/outlines/${a}`], failed: [] } });
      expect(outlines()).toEqual([`${late}.json`]);
      const retry = await engine.commitSpecialized("workspace_prune", { planId: reviewed.planId, approvalToken: token });
      expect(retry).toMatchObject({ status: "committed", replayed: true });
      expect(outlines()).toEqual([`${late}.json`]);
    });

    it("refuses a second commit while the first is mid-delete, then the first completes once", async () => {
      await seed();
      let entered!: () => void;
      let release!: () => void;
      const inside = new Promise<void>((r) => { entered = r; });
      const gate = new Promise<void>((r) => { release = r; });
      let removals = 0;
      const { pruner, engine, es } = wire({ afterFenceBump: async () => { entered(); await gate; }, beforeRemove: () => { removals += 1; } });
      const reviewed = await planned(pruner);
      await engine.submitPlan(reviewed);
      const t1 = tokenFor(reviewed, "workspace_prune");
      const first = engine.commit({ planId: reviewed.planId, approvalToken: t1 });
      await inside;
      const quiet = engineWith({ prune: createPruneExecutor(createCachePruner({ root: home, now: () => T0 })) }, es);
      expect(await quiet.commit({ planId: reviewed.planId, approvalToken: t1 })).toMatchObject({ status: "refused", reason: "EXECUTOR_REFUSED", executorReason: "IN_PROGRESS" });
      release();
      expect(await first).toMatchObject({ status: "committed", replayed: false });
      expect(removals).toBe(1);
      expect(outlines()).toEqual([]);
    });
  });
});
