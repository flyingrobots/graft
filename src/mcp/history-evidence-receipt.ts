// History evidence for paused and unavailable bindings (G7.7).
// One record names the selected binding, its frozen watermark, gaps and coverage,
// and never implies freshness. See docs/design/SURFACE_g7-7-paused-unavailable-receipts.md.

import type { HistoryBinding, HistoryCoverage, HistoryWatermark, PauseReason } from "./history-binding.js";
import type { BindingCandidate, BindingSelection, BindingSelector, SelectionRule } from "./history-binding-selection.js";
import { assessFeature, requirementFor, type FeatureAssessRequest, type Shortfall } from "./history-feature-requirements.js";
import { createSelectionAssessor } from "./history-scope-completeness.js";
import type { TemporalCompleteness } from "./history-temporal-coverage.js";

/** A frozen watermark is not current, and an active one is merely unverified: there is no "current". */
export type EvidenceFreshness = "frozen" | "unverified";
export type EvidenceGaps = "none" | "present" | "unknown";

export type HistoryEvidence =
  | {
    readonly kind: "history-evidence";
    readonly schemaVersion: 1;
    readonly outcome: "assessed";
    readonly feature: string;
    readonly freshness: EvidenceFreshness;
    readonly rule: SelectionRule;
    readonly historyBindingId: string;
    readonly trackingScopeId: string;
    readonly lifecycle: "active" | "paused";
    readonly pauseReason?: PauseReason;
    readonly watermark: HistoryWatermark;
    readonly coverage: HistoryCoverage;
    readonly gaps: EvidenceGaps;
    readonly scopeCompleteness: "complete" | "partial" | "insufficient";
    readonly temporalCompleteness: TemporalCompleteness;
    readonly satisfied: boolean;
    readonly shortfalls: readonly Shortfall[];
    readonly code?: "INSUFFICIENT_SCOPE";
  }
  | {
    readonly kind: "history-evidence";
    readonly schemaVersion: 1;
    readonly outcome: "ambiguous";
    readonly feature: string;
    readonly code: "HISTORY_BINDING_AMBIGUOUS";
    readonly candidates: readonly BindingCandidate[];
  }
  | {
    readonly kind: "history-evidence";
    readonly schemaVersion: 1;
    readonly outcome: "unavailable";
    readonly feature: string;
    readonly code: "HISTORY_UNAVAILABLE" | "HISTORY_CORRUPT";
  }
  | {
    readonly kind: "history-evidence";
    readonly schemaVersion: 1;
    readonly outcome: "none";
    readonly feature: string;
    readonly code: "WORKSPACE_TRACKING_REQUIRED";
  };

export interface HistoryEvidenceBuilder {
  build(request: FeatureAssessRequest): Promise<HistoryEvidence>;
}

const REQUEST_KEYS = ["feature", "workspaceId", "historyBindingId", "trackingScopeId", "scope", "window"] as const;
const MAX_DEPTH = 16;
const MAX_NODES = 10_000;

/** Copy untrusted data as plain values: own data properties only, no accessors, symbols or exotic objects. */
function plainCopy(value: unknown, budget: { nodes: number }, depth: number): unknown {
  if (depth > MAX_DEPTH || ++budget.nodes > MAX_NODES) throw new Error("Request is too deep or too large");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Request holds a non-finite number");
    return value;
  }
  if (typeof value !== "object") throw new Error("Request holds a non-data value");
  if (Object.getOwnPropertySymbols(value).length > 0) throw new Error("Request holds a symbol key");
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new Error("Request holds a non-plain array");
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (d === undefined || !("value" in d)) throw new Error("Request holds a sparse array or accessor");
      out.push(plainCopy(d.value, budget, depth + 1));
    }
    if (Object.getOwnPropertyNames(value).length !== value.length + 1) throw new Error("Request array has extra properties");
    return out;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error("Request holds a non-plain object");
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d === undefined || !("value" in d) || d.enumerable !== true) throw new Error("Request holds an accessor or hidden property");
    Object.defineProperty(out, key, { value: plainCopy(d.value, budget, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function snapshot(request: unknown): FeatureAssessRequest {
  if (typeof request !== "object" || request === null || Array.isArray(request)) throw new Error("Invalid history evidence request");
  for (const key of REQUEST_KEYS) {
    if (key in request && !Object.hasOwn(request, key)) throw new Error(`Inherited request field: ${key}`);
  }
  if (Object.getPrototypeOf(request) !== Object.prototype && Object.getPrototypeOf(request) !== null) {
    throw new Error("Request is not plain data");
  }
  return plainCopy(request, { nodes: 0 }, 0) as FeatureAssessRequest;
}

const CORRUPT: BindingSelection = { status: "unavailable", code: "HISTORY_CORRUPT" };

const GAPS: Record<HistoryCoverage["continuity"], EvidenceGaps> = { continuous: "none", gapped: "present", unknown: "unknown" };

function watermarkOf(w: HistoryWatermark): HistoryWatermark {
  return {
    observedAt: w.observedAt,
    ...(w.commit === undefined ? {} : { commit: w.commit }),
    ...(w.sequence === undefined ? {} : { sequence: w.sequence }),
  };
}

type CoveragePoint = { readonly observedAt: string; readonly commit?: string };
const point = (p: CoveragePoint): CoveragePoint => ({ observedAt: p.observedAt, ...(p.commit === undefined ? {} : { commit: p.commit }) });
function projectCoverage<C extends { readonly from?: CoveragePoint; readonly through: CoveragePoint }>(c: C): C {
  const { from, through, ...rest } = c;
  return { ...rest, ...(from === undefined ? {} : { from: point(from) }), through: point(through) } as C;
}

export function createHistoryEvidenceBuilder(selector: BindingSelector): HistoryEvidenceBuilder {
  return {
    async build(raw) {
      const request = snapshot(raw);
      const feature = requirementFor((request as unknown as Record<string, unknown>)["feature"]).feature;
      // One selection per build: the binding assessed is the binding reported.
      let captured: HistoryBinding | undefined;
      const capturing: BindingSelector = {
        async select(r) {
          const selected = await selector.select(r);
          if (selected.status !== "selected") return selected;
          const b = selected.binding;
          const keyed = b.workspaceId === r.workspaceId && (r.historyBindingId === undefined || b.historyBindingId === r.historyBindingId);
          if (!keyed) return CORRUPT;
          captured = b;
          return selected;
        },
      };
      const assessed = await assessFeature(createSelectionAssessor(capturing), request);
      const head = { kind: "history-evidence", schemaVersion: 1, feature } as const;
      switch (assessed.status) {
        case "none": return { ...head, outcome: "none", code: "WORKSPACE_TRACKING_REQUIRED" };
        case "unavailable": return { ...head, outcome: "unavailable", code: assessed.code };
        case "ambiguous":
          return {
            ...head, outcome: "ambiguous", code: "HISTORY_BINDING_AMBIGUOUS",
            candidates: assessed.candidates.map((c) => ({ historyBindingId: c.historyBindingId, trackingScopeId: c.trackingScopeId })),
          };
        case "assessed": break;
      }
      const binding = captured;
      if (binding === undefined) return { ...head, outcome: "unavailable", code: "HISTORY_CORRUPT" };
      return {
        ...head,
        outcome: "assessed",
        freshness: assessed.stale ? "frozen" : "unverified",
        rule: assessed.rule,
        historyBindingId: binding.historyBindingId,
        trackingScopeId: binding.trackingScopeId,
        lifecycle: binding.lifecycle,
        ...(binding.pauseReason === undefined ? {} : { pauseReason: binding.pauseReason }),
        watermark: watermarkOf(binding.watermark),
        coverage: projectCoverage(assessed.coverage),
        gaps: GAPS[assessed.coverage.continuity],
        scopeCompleteness: assessed.scopeCompleteness,
        temporalCompleteness: assessed.temporalCompleteness,
        satisfied: assessed.satisfied,
        shortfalls: [...assessed.shortfalls],
        ...("code" in assessed ? { code: assessed.code } : {}),
      };
    },
  };
}
