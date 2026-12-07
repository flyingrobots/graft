// Historical feature adapters (G7.8): history-backed tools answer only through
// binding selection and completeness rules.
// See docs/design/SURFACE_g7-8-historical-feature-adapters.md.

import type { BindingSelector } from "./history-binding-selection.js";
import { createHistoryEvidenceBuilder, type HistoryEvidence } from "./history-evidence-receipt.js";
import { requirementFor } from "./history-feature-requirements.js";

/** What a runtime supplies so a tool can be gated: the selector, the workspace and the scope the query targets. */
export interface HistoryFeatureSource {
  readonly selector: BindingSelector;
  readonly workspaceId: string;
  readonly historyBindingId?: string | undefined;
  readonly trackingScopeId?: string | undefined;
  readonly scope: unknown;
}

export type HistoryRefusalCode =
  | "INSUFFICIENT_HISTORY_COVERAGE"
  | "HISTORY_BINDING_AMBIGUOUS"
  | "HISTORY_UNAVAILABLE"
  | "HISTORY_CORRUPT"
  | "WORKSPACE_TRACKING_REQUIRED";

export interface HistoryRefusal {
  readonly error: HistoryRefusalCode;
  readonly feature: string;
  readonly historyEvidence: HistoryEvidence;
}

export type HistoryGuard =
  | { readonly status: "unmanaged" }
  | { readonly status: "proceed"; readonly evidence: HistoryEvidence }
  | { readonly status: "refused"; readonly body: HistoryRefusal };

const SOURCE_KEYS = new Set(["selector", "workspaceId", "historyBindingId", "trackingScopeId", "scope"]);
const MAX_SCOPE_DEPTH = 8;

function ownData(source: object, key: string): unknown {
  if (!Object.hasOwn(source, key)) return undefined;
  const d = Object.getOwnPropertyDescriptor(source, key);
  if (d === undefined || !("value" in d)) throw new Error(`History source field ${key} is not plain data`);
  return d.value;
}

function ownString(source: object, key: string): string | undefined {
  const v = ownData(source, key);
  if (v !== undefined && typeof v !== "string") throw new Error(`History source field ${key} must be a string`);
  return v;
}

function plain(value: unknown, depth: number): unknown {
  if (depth > MAX_SCOPE_DEPTH) throw new Error("History source scope is too deep");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object") throw new Error("History source scope is not plain data");
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new Error("History source scope is not plain data");
    return Array.from({ length: value.length }, (_, i) => plain(ownData(value, String(i)), depth + 1));
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error("History source scope is not plain data");
  if (Object.getOwnPropertySymbols(value).length > 0) throw new Error("History source scope is not plain data");
  const out: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    Object.defineProperty(out, key, { value: plain(ownData(value, key), depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** The source is read exactly once, synchronously, so a later change to the caller's object cannot split the answer. */
function snapshot(source: HistoryFeatureSource): HistoryFeatureSource {
  if (typeof source !== "object" || Array.isArray(source)) throw new Error("Invalid history source");
  for (const key of Object.keys(source)) {
    if (!SOURCE_KEYS.has(key)) throw new Error(`Unknown history source field: ${key}`);
  }
  for (const key of SOURCE_KEYS) {
    if (key in source && !Object.hasOwn(source, key)) throw new Error(`Inherited history source field: ${key}`);
  }
  const selector = ownData(source, "selector") as BindingSelector | undefined;
  if (typeof selector !== "object" || typeof selector.select !== "function") throw new Error("History source needs a selector");
  const workspaceId = ownString(source, "workspaceId");
  if (workspaceId === undefined) throw new Error("History source needs a workspaceId");
  const historyBindingId = ownString(source, "historyBindingId");
  const trackingScopeId = ownString(source, "trackingScopeId");
  return {
    selector, workspaceId,
    ...(historyBindingId === undefined ? {} : { historyBindingId }),
    ...(trackingScopeId === undefined ? {} : { trackingScopeId }),
    scope: plain(ownData(source, "scope"), 0),
  };
}

/** Gate one tool call. One evidence build means one selection: the binding assessed is the binding reported. */
export async function guardHistoryFeature(source: HistoryFeatureSource | undefined, feature: string): Promise<HistoryGuard> {
  if (source === undefined) return { status: "unmanaged" };
  const copy = snapshot(source);
  const name = requirementFor(feature).feature;
  const evidence = await createHistoryEvidenceBuilder(copy.selector).build({
    feature: name,
    workspaceId: copy.workspaceId,
    ...(copy.historyBindingId === undefined ? {} : { historyBindingId: copy.historyBindingId }),
    ...(copy.trackingScopeId === undefined ? {} : { trackingScopeId: copy.trackingScopeId }),
    scope: copy.scope,
  });
  if (evidence.outcome === "assessed") {
    if (evidence.satisfied) return { status: "proceed", evidence };
    return { status: "refused", body: { error: "INSUFFICIENT_HISTORY_COVERAGE", feature: name, historyEvidence: evidence } };
  }
  return { status: "refused", body: { error: evidence.code, feature: name, historyEvidence: evidence } };
}
