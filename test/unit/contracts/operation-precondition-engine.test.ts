import { describe, expect, it } from "vitest";
import {
  buildOperationPlan,
  parseOperationPlan,
  serializeOperationPlan,
  type OperationPlan,
} from "../../../src/contracts/operation-plan.js";
import {
  guardedCommit,
  recheckPreconditions,
  type Observation,
} from "../../../src/contracts/operation-precondition-engine.js";

const NOW = new Date("2026-06-19T00:30:00.000Z");

function plan(): OperationPlan {
  const r = buildOperationPlan({
    operation: "track",
    workspaceId: "ws_abc",
    incarnationId: "wi_cur",
    createdAt: "2026-06-19T00:00:00.000Z",
    expiresAt: "2026-06-19T01:00:00.000Z",
    preconditions: {
      trackingScopeId: "ts_docs",
      grantEpoch: 7,
      historyStorage: "graft-managed",
      maintenanceMode: "session-bound",
      generations: { workspace: 3, history: 12 },
    },
    effects: { targets: ["hb_b/provider", "hb_a/provider"], writeTargets: ["hb_a/provider"], targetRepoMutation: false, retainedArtifacts: [] },
    residualRecords: [],
    approval: {},
  });
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

const observed = (over: Partial<Observation> = {}): Observation => ({
  workspaceId: "ws_abc",
  incarnationId: "wi_cur",
  targets: ["hb_a/provider", "hb_b/provider"],
  preconditions: {
    trackingScopeId: "ts_docs",
    grantEpoch: 7,
    historyStorage: "graft-managed",
    maintenanceMode: "session-bound",
    generations: { workspace: 3, history: 12 },
  },
  ...over,
});

const withPre = (patch: Record<string, unknown>): Observation => {
  const o = observed();
  return { ...o, preconditions: { ...o.preconditions, ...patch } as Observation["preconditions"] };
};

describe("recheckPreconditions", () => {
  it("passes when nothing changed", () => {
    expect(recheckPreconditions(plan(), observed(), NOW)).toEqual({ ok: true });
  });

  it("ignores extra observed facts the plan did not review", () => {
    expect(recheckPreconditions(plan(), withPre({ unrelated: 1 }), NOW).ok).toBe(true);
  });

  it.each([
    ["incarnation replaced", observed({ incarnationId: "wi_new" }), "incarnationId"],
    ["workspace differs", observed({ workspaceId: "ws_other" }), "workspaceId"],
    ["scope changed", withPre({ trackingScopeId: "ts_other" }), "precondition:trackingScopeId"],
    ["visibility epoch bumped", withPre({ grantEpoch: 8 }), "precondition:grantEpoch"],
    ["storage mode changed", withPre({ historyStorage: "repo-local" }), "precondition:historyStorage"],
    ["maintenance mode changed", withPre({ maintenanceMode: "off" }), "precondition:maintenanceMode"],
    ["nested generation advanced", withPre({ generations: { workspace: 4, history: 12 } }), "precondition:generations"],
    ["target path added", observed({ targets: ["hb_a/provider", "hb_b/provider", "hb_c/x"] }), "targets"],
    ["target path missing", observed({ targets: ["hb_a/provider"] }), "targets"],
  ])("is stale when %s", (_n, obs, key) => {
    const r = recheckPreconditions(plan(), obs, NOW);
    expect(r).toEqual({ ok: false, reason: "OPERATION_PLAN_STALE", changed: [key] });
  });

  it("fails closed when an observed fact is missing", () => {
    const o = observed();
    const { grantEpoch: _g, ...rest } = o.preconditions as Record<string, unknown>;
    const r = recheckPreconditions(plan(), { ...o, preconditions: rest as Observation["preconditions"] }, NOW);
    expect(r).toEqual({ ok: false, reason: "OPERATION_PLAN_STALE", changed: ["precondition:grantEpoch"] });
  });

  it("is stale when expired", () => {
    const r = recheckPreconditions(plan(), observed(), new Date("2026-06-19T01:00:00.000Z"));
    expect(r).toEqual({ ok: false, reason: "OPERATION_PLAN_STALE", changed: ["expired"] });
  });

  it("reports every changed fact, sorted, without echoing values", () => {
    const r = recheckPreconditions(plan(), { ...withPre({ grantEpoch: 9, trackingScopeId: "secret-scope" }), incarnationId: "wi_new" }, NOW);
    expect(r).toEqual({
      ok: false,
      reason: "OPERATION_PLAN_STALE",
      changed: ["incarnationId", "precondition:grantEpoch", "precondition:trackingScopeId"],
    });
    expect(JSON.stringify(r)).not.toContain("secret-scope");
  });

  it("distinguishes 7 from '7' and key order in nested maps does not matter", () => {
    expect(recheckPreconditions(plan(), withPre({ grantEpoch: "7" }), NOW).ok).toBe(false);
    expect(recheckPreconditions(plan(), withPre({ generations: { history: 12, workspace: 3 } }), NOW).ok).toBe(true);
  });
});

describe("restart", () => {
  it("rechecks a plan that was serialized and parsed identically", () => {
    const p = plan();
    const parsed = parseOperationPlan(serializeOperationPlan(p));
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(recheckPreconditions(parsed.plan, observed(), NOW)).toEqual(recheckPreconditions(p, observed(), NOW));
    expect(recheckPreconditions(parsed.plan, withPre({ grantEpoch: 8 }), NOW).ok).toBe(false);
  });
});

describe("guardedCommit", () => {
  it("does not apply a stale plan", async () => {
    let applied = 0;
    const r = await guardedCommit(plan(), () => withPre({ grantEpoch: 8 }), () => { applied += 1; }, NOW);
    expect(r.ok).toBe(false);
    expect(applied).toBe(0);
  });

  it("applies a fresh plan once and returns the apply result", async () => {
    const r = await guardedCommit(plan(), () => observed(), () => "done", NOW);
    expect(r).toEqual({ ok: true, value: "done" });
  });

  it("reads the observation after the caller's lock, so racing commits apply exactly once", async () => {
    const state = { generation: 3 };
    let tail: Promise<unknown> = Promise.resolve();
    const locked = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = tail.then(fn);
      tail = run.catch(() => undefined);
      return run;
    };
    const p = plan();
    let applied = 0;
    const commit = (): Promise<unknown> => locked(() => guardedCommit(
      p,
      () => withPre({ generations: { workspace: state.generation, history: 12 } }),
      async () => { await Promise.resolve(); applied += 1; state.generation += 1; },
      NOW,
    ));
    const results = await Promise.all(Array.from({ length: 8 }, commit)) as { ok: boolean }[];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(applied).toBe(1);
    expect(state.generation).toBe(4);
  });

  it("surfaces an apply failure without reporting stale", async () => {
    await expect(guardedCommit(plan(), () => observed(), () => { throw new Error("boom"); }, NOW)).rejects.toThrow("boom");
  });
});
