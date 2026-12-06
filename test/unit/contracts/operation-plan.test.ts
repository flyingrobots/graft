import { describe, expect, it } from "vitest";
import {
  buildOperationPlan,
  checkPlanFresh,
  parseOperationPlan,
  serializeOperationPlan,
  verifyPlanTargets,
  type OperationPlanInput,
} from "../../../src/contracts/operation-plan.js";

const base = (over: Partial<OperationPlanInput> = {}): OperationPlanInput => ({
  operation: "track",
  workspaceId: "ws_abc",
  incarnationId: "wi_cur",
  createdAt: "2026-06-19T00:00:00.000Z",
  expiresAt: "2026-06-19T01:00:00.000Z",
  preconditions: { trackingScopeId: "ts_docs", grantEpoch: 7, historyStorage: "graft-managed" },
  effects: {
    targets: ["hb_b/provider", "hb_a/provider"],
    writeTargets: ["store/x"],
    targetRepoMutation: false,
    retainedArtifacts: [],
  },
  residualRecords: [],
  approval: { scope: "enable_structural_history", audience: "graft-daemon" },
  ...over,
});

function built(over: Partial<OperationPlanInput> = {}) {
  const r = buildOperationPlan(base(over));
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
  return r.plan;
}

describe("buildOperationPlan identity", () => {
  it("is invariant under target and key ordering", () => {
    const a = built();
    const b = built({
      effects: { retainedArtifacts: [], targetRepoMutation: false, writeTargets: ["store/x"], targets: ["hb_a/provider", "hb_b/provider", "hb_a/provider"] },
      preconditions: { historyStorage: "graft-managed", grantEpoch: 7, trackingScopeId: "ts_docs" },
    });
    expect(b.planDigest).toBe(a.planDigest);
    expect(b.planId).toBe(a.planId);
    expect(a.effects.targets).toEqual(["hb_a/provider", "hb_b/provider"]);
    expect(a.planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a.planId).toMatch(/^op_[a-z2-7]{26}$/);
  });

  it.each([
    ["operation", { operation: "prune", residualRecords: [] }],
    ["workspace", { workspaceId: "ws_other" }],
    ["incarnation", { incarnationId: "wi_other" }],
    ["expiry", { expiresAt: "2026-06-19T02:00:00.000Z" }],
    ["precondition", { preconditions: { trackingScopeId: "ts_docs", grantEpoch: 8, historyStorage: "graft-managed" } }],
    ["target set", { effects: { targets: ["hb_a/provider"], writeTargets: ["store/x"], targetRepoMutation: false, retainedArtifacts: [] } }],
    ["target mutation", { effects: { targets: ["hb_a/provider", "hb_b/provider"], writeTargets: ["store/x"], targetRepoMutation: true, retainedArtifacts: [] } }],
    ["residuals", { residualRecords: [{ kind: "consent-audit", retentionDays: 90, containsAbsolutePaths: false }] }],
  ] as const)("digest changes with %s", (_name, over) => {
    expect(built(over as Partial<OperationPlanInput>).planDigest).not.toBe(built().planDigest);
  });

  it("excludes approval from the digest", () => {
    const other = built({ approval: { scope: "different", audience: "elsewhere" } });
    expect(other.planDigest).toBe(built().planDigest);
  });
});

describe("serialize and parse", () => {
  it("round-trips byte-identically (restart)", () => {
    const plan = built();
    const bytes = serializeOperationPlan(plan);
    const parsed = parseOperationPlan(bytes);
    expect(parsed).toEqual({ ok: true, plan });
    expect(Buffer.from(serializeOperationPlan(plan)).equals(Buffer.from(bytes))).toBe(true);
  });

  it("refuses a plan whose body was altered after digesting", () => {
    const plan = built();
    const forged = { ...plan, effects: { ...plan.effects, targets: ["hb_evil/provider"] } };
    const r = parseOperationPlan(serializeOperationPlan(forged));
    expect(r).toEqual({ ok: false, reason: "OPERATION_PLAN_STALE", detail: "digest-mismatch" });
  });

  it("refuses a plan whose claimed digest or ID disagrees with its body", () => {
    const plan = built();
    const stale = { reason: "OPERATION_PLAN_STALE", detail: "digest-mismatch" };
    const badDigest = parseOperationPlan(serializeOperationPlan({ ...plan, planDigest: `sha256:${"0".repeat(64)}` }));
    expect(badDigest).toEqual({ ok: false, ...stale });
    const badId = parseOperationPlan(serializeOperationPlan({ ...plan, planId: built({ workspaceId: "ws_x" }).planId }));
    expect(badId).toEqual({ ok: false, ...stale });
  });

  it("refuses garbage bytes", () => {
    const r = parseOperationPlan(Uint8Array.from([0xff, 0x00]));
    expect(r.ok).toBe(false);
  });
});

describe("freshness and targets", () => {
  it("is fresh before expiry and stale at or after it", () => {
    const plan = built();
    expect(checkPlanFresh(plan, new Date("2026-06-19T00:59:59.999Z"))).toEqual({ ok: true });
    expect(checkPlanFresh(plan, new Date("2026-06-19T01:00:00.000Z"))).toEqual({
      ok: false, reason: "OPERATION_PLAN_STALE", detail: "expired",
    });
  });

  it("accepts exactly the reviewed target set in any order", () => {
    expect(verifyPlanTargets(built(), ["hb_b/provider", "hb_a/provider"])).toEqual({ ok: true });
  });

  it("refuses an extra, missing or substituted target", () => {
    const plan = built();
    for (const actual of [
      ["hb_a/provider", "hb_b/provider", "hb_c/provider"],
      ["hb_a/provider"],
      ["hb_a/provider", "hb_c/provider"],
      [],
    ]) {
      expect(verifyPlanTargets(plan, actual)).toEqual({ ok: false, reason: "OPERATION_PLAN_STALE", detail: "target-set-mismatch" });
    }
  });
});

describe("input validation", () => {
  it.each([
    ["unknown operation", { operation: "bogus" }],
    ["empty target set", { effects: { targets: [], writeTargets: [], targetRepoMutation: false, retainedArtifacts: [] } }],
    ["empty target string", { effects: { targets: [""], writeTargets: [], targetRepoMutation: false, retainedArtifacts: [] } }],
    ["non-canonical expiry", { expiresAt: "2026-06-19 01:00" }],
    ["expiry not after creation", { expiresAt: "2026-06-19T00:00:00.000Z" }],
    ["non-integer precondition", { preconditions: { n: 1.5 } }],
    ["negative retention", { residualRecords: [{ kind: "k", retentionDays: -1, containsAbsolutePaths: false }] }],
  ] as const)("rejects %s", (_n, over) => {
    const r = buildOperationPlan(base(over as unknown as Partial<OperationPlanInput>));
    expect(r.ok).toBe(false);
  });

  it.each(["purge-history", "forget", "prune", "relink", "delete-target"] as const)(
    "requires explicit residual disclosure for destructive %s",
    (operation) => {
      const input = { ...base({ operation }), residualRecords: undefined } as unknown as OperationPlanInput;
      expect(buildOperationPlan(input)).toEqual({ ok: false, reason: "RESIDUAL_DISCLOSURE_REQUIRED" });
      expect(buildOperationPlan(base({ operation, residualRecords: [] })).ok).toBe(true);
    },
  );
});
