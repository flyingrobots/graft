import { relateScopes } from "../contracts/workspace-scope-algebra.js";
import type { HistoryCoverage } from "./history-binding.js";
import { assessTemporal, parseTemporalRequest, type TemporalCompleteness } from "./history-temporal-coverage.js";
import type { BindingSelection, BindingSelector, SelectionRule } from "./history-binding-selection.js";

/** A claim a history tool makes: restrictable to an intersection, or about the whole workspace. */
export type ScopeClaim = "restrictable" | "whole-workspace";

export type ScopeAssessment =
  | { readonly scopeCompleteness: "complete" | "partial" }
  | { readonly scopeCompleteness: "insufficient"; readonly code: "INSUFFICIENT_SCOPE" };

export interface ScopeAssessmentRequest {
  readonly tracked: unknown;
  readonly requested: unknown;
  readonly claim: ScopeClaim;
}

const ASSESS_KEYS = new Set(["tracked", "requested", "claim"]);
const WORKSPACE = { root: "", include: ["**/*"], exclude: [] as string[] };

const COMPLETE: ScopeAssessment = { scopeCompleteness: "complete" };
const PARTIAL: ScopeAssessment = { scopeCompleteness: "partial" };
const INSUFFICIENT: ScopeAssessment = { scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE" };

function coversWorkspace(scope: unknown): boolean {
  const relation = relateScopes(scope, WORKSPACE);
  return relation === "equivalent" || relation === "contains";
}

/** Conservative: only a proven relation reports more than insufficient. */
export function assessScope(request: ScopeAssessmentRequest): ScopeAssessment {
  for (const key of Object.keys(request)) {
    if (!ASSESS_KEYS.has(key)) throw new Error(`Unknown assessment field: ${key}`);
  }
  const claim: string = request.claim;
  if (claim !== "restrictable" && claim !== "whole-workspace") {
    throw new Error("Unknown claim kind");
  }
  const { tracked, requested } = request;
  if (request.claim === "whole-workspace") {
    return coversWorkspace(tracked) && coversWorkspace(requested) ? COMPLETE : INSUFFICIENT;
  }
  switch (relateScopes(tracked, requested)) {
    case "equivalent":
    case "contains": return COMPLETE;
    case "contained-by":
    case "overlaps": return PARTIAL;
    case "disjoint":
    case "unknown": return INSUFFICIENT;
  }
}

export interface SelectionAssessRequest {
  readonly workspaceId: string;
  readonly historyBindingId?: string | undefined;
  readonly trackingScopeId?: string | undefined;
  readonly scope: unknown;
  readonly claim: ScopeClaim;
  /** Temporal requirement; absent means a full-history claim. */
  readonly temporal?: unknown;
}

export type AssessedSelection =
  | ({
    readonly status: "assessed";
    readonly rule: SelectionRule;
    readonly stale: boolean;
    readonly temporalCompleteness: TemporalCompleteness;
    readonly coverage: HistoryCoverage;
  } & ScopeAssessment)
  | Exclude<BindingSelection, { readonly status: "selected" }>;

export interface SelectionAssessor {
  assess(request: SelectionAssessRequest): Promise<AssessedSelection>;
}

const SELECTION_KEYS = new Set(["workspaceId", "historyBindingId", "trackingScopeId", "scope", "claim", "temporal"]);

/** Selection first (G7.1), then spatial completeness (G7.2) and temporal coverage (G7.3), reported independently of the one selected binding. Candidates are never merged. */
export function createSelectionAssessor(selector: BindingSelector): SelectionAssessor {
  return {
    async assess(request) {
      for (const key of Object.keys(request)) {
        if (!SELECTION_KEYS.has(key)) throw new Error(`Unknown assessment field: ${key}`);
      }
      const { claim, temporal, ...selection } = request;
      const temporalRequest = parseTemporalRequest(temporal);
      const selected = await selector.select(selection);
      if (selected.status !== "selected") return selected;
      const verdict = assessScope({ tracked: selected.binding.scope, requested: request.scope, claim });
      const source = selected.binding.coverage;
      // Project the protected fields so an unexpected stored field is never echoed.
      const coverage: HistoryCoverage = {
        basis: source.basis,
        ...(source.from === undefined ? {} : { from: source.from }),
        ...(source.through === undefined ? {} : { through: source.through }),
        continuity: source.continuity,
      };
      const temporalCompleteness = assessTemporal({ coverage, ...temporalRequest });
      return { status: "assessed", rule: selected.rule, stale: selected.stale, temporalCompleteness, coverage, ...verdict };
    },
  };
}
