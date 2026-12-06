import type { HistoryCoverage } from "./history-binding.js";
import { assessFeature, type FeatureAssessRequest, type FeatureAssessment, type Shortfall } from "./history-feature-requirements.js";
import type { SelectionAssessor } from "./history-scope-completeness.js";

export type CoveredAssessment = Extract<FeatureAssessment, { readonly status: "assessed" }>;

export type CoverageGateResult =
  | { readonly status: "covered"; readonly assessment: CoveredAssessment }
  | {
    readonly status: "error";
    readonly code: "INSUFFICIENT_HISTORY_COVERAGE";
    readonly feature: string;
    readonly shortfalls: readonly Shortfall[];
    readonly scopeCompleteness: CoveredAssessment["scopeCompleteness"];
    readonly temporalCompleteness: CoveredAssessment["temporalCompleteness"];
    readonly stale: boolean;
    readonly coverage: HistoryCoverage;
  }
  | {
    readonly status: "error";
    readonly code: "HISTORY_BINDING_AMBIGUOUS";
    readonly candidates: readonly { readonly historyBindingId: string; readonly trackingScopeId: string }[];
  }
  | { readonly status: "error"; readonly code: "HISTORY_UNAVAILABLE" | "HISTORY_CORRUPT" | "WORKSPACE_TRACKING_REQUIRED" };

function point(p: { readonly observedAt?: string | undefined; readonly commit?: string | undefined } | undefined) {
  if (p === undefined) return undefined;
  return { ...(p.observedAt === undefined ? {} : { observedAt: p.observedAt }), ...(p.commit === undefined ? {} : { commit: p.commit }) };
}

/** Run the feature assessment and turn every claim the available continuity cannot support into a typed error. Output is a fresh projection of named fields. */
export async function requireFeatureCoverage(assessor: SelectionAssessor, request: FeatureAssessRequest): Promise<CoverageGateResult> {
  const a = await assessFeature(assessor, request);
  switch (a.status) {
    case "none": return { status: "error", code: "WORKSPACE_TRACKING_REQUIRED" };
    case "unavailable": return { status: "error", code: a.code === "HISTORY_CORRUPT" ? "HISTORY_CORRUPT" : "HISTORY_UNAVAILABLE" };
    case "ambiguous":
      return {
        status: "error", code: "HISTORY_BINDING_AMBIGUOUS",
        candidates: a.candidates.map((c) => ({ historyBindingId: c.historyBindingId, trackingScopeId: c.trackingScopeId })),
      };
    case "assessed": {
      const from = point(a.coverage.from);
      const through = point(a.coverage.through);
      const coverage: HistoryCoverage = {
        basis: a.coverage.basis,
        ...(from === undefined ? {} : { from }),
        ...(through === undefined ? {} : { through }),
        continuity: a.coverage.continuity,
      };
      if (a.satisfied) {
        return {
          status: "covered",
          assessment: {
            status: "assessed", rule: a.rule, stale: a.stale,
            ...(a.scopeCompleteness === "insufficient" ? { scopeCompleteness: a.scopeCompleteness, code: a.code } : { scopeCompleteness: a.scopeCompleteness }),
            temporalCompleteness: a.temporalCompleteness, coverage,
            requirement: { ...a.requirement }, satisfied: a.satisfied, shortfalls: [...a.shortfalls],
          },
        };
      }
      return {
        status: "error", code: "INSUFFICIENT_HISTORY_COVERAGE", feature: a.requirement.feature,
        shortfalls: [...a.shortfalls], scopeCompleteness: a.scopeCompleteness, temporalCompleteness: a.temporalCompleteness, stale: a.stale,
        coverage,
      };
    }
  }
}
