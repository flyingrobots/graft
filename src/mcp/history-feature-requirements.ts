import type { CoveragePoint } from "./history-binding.js";
import type { AssessedSelection, ScopeClaim, SelectionAssessor } from "./history-scope-completeness.js";
import type { TemporalClaim, TemporalCompleteness } from "./history-temporal-coverage.js";

export type SpatialLevel = "insufficient" | "partial" | "complete";

export interface FeatureRequirement {
  readonly feature: string;
  readonly spatialClaim: ScopeClaim;
  readonly temporalClaim: TemporalClaim;
  readonly minSpatial: SpatialLevel;
  readonly minTemporal: TemporalCompleteness;
}

type Entry = Omit<FeatureRequirement, "feature">;

const CATALOG: ReadonlyMap<string, Entry> = new Map<string, Entry>([
  ["dead-symbol", { spatialClaim: "whole-workspace", temporalClaim: "full-history", minSpatial: "complete", minTemporal: "complete" }],
  ["never-referenced", { spatialClaim: "whole-workspace", temporalClaim: "full-history", minSpatial: "complete", minTemporal: "complete" }],
  ["structural-churn", { spatialClaim: "restrictable", temporalClaim: "full-history", minSpatial: "complete", minTemporal: "complete" }],
  ["symbol-history", { spatialClaim: "restrictable", temporalClaim: "windowed", minSpatial: "partial", minTemporal: "partial" }],
  ["file-history", { spatialClaim: "restrictable", temporalClaim: "windowed", minSpatial: "partial", minTemporal: "partial" }],
]);

/** The coverage a history feature needs. Only catalog features exist; inherited names do not. */
export function requirementFor(feature: unknown): FeatureRequirement {
  const entry = typeof feature === "string" ? CATALOG.get(feature) : undefined;
  if (typeof feature !== "string" || entry === undefined) throw new Error("Unknown history feature");
  return { feature, ...entry };
}

export interface FeatureWindow {
  readonly from?: CoveragePoint | undefined;
  readonly through?: CoveragePoint | undefined;
}

export interface FeatureAssessRequest {
  readonly feature: string;
  readonly workspaceId: string;
  readonly historyBindingId?: string | undefined;
  readonly trackingScopeId?: string | undefined;
  readonly scope: unknown;
  /** Only for windowed features; a full-history feature has no window. */
  readonly window?: FeatureWindow | undefined;
}

export type Shortfall = "spatial" | "temporal";

export type FeatureAssessment =
  | (Extract<AssessedSelection, { readonly status: "assessed" }> & {
    readonly requirement: FeatureRequirement;
    readonly satisfied: boolean;
    readonly shortfalls: readonly Shortfall[];
  })
  | Exclude<AssessedSelection, { readonly status: "assessed" }>;

const REQUEST_KEYS = new Set(["feature", "workspaceId", "historyBindingId", "trackingScopeId", "scope", "window"]);
const WINDOW_KEYS = new Set(["from", "through"]);
const SPATIAL_RANK: Record<SpatialLevel, number> = { insufficient: 0, partial: 1, complete: 2 };
const TEMPORAL_RANK: Record<TemporalCompleteness, number> = { unknown: 0, insufficient: 1, partial: 2, complete: 3 };

function optionalString(request: Record<string, unknown>, key: string): string | undefined {
  const value = request[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`Invalid ${key}`);
  return value;
}

/** The feature fixes the claims; the caller supplies only identity, scope and (windowed) the window. */
export async function assessFeature(assessor: SelectionAssessor, request: FeatureAssessRequest): Promise<FeatureAssessment> {
  for (const key of Object.keys(request)) {
    if (!REQUEST_KEYS.has(key)) throw new Error(`Unknown feature request field: ${key}`);
  }
  const raw = request as unknown as Record<string, unknown>;
  const requirement = requirementFor(raw["feature"]);
  const workspaceId = optionalString(raw, "workspaceId");
  if (workspaceId === undefined) throw new Error("Invalid workspaceId");
  const historyBindingId = optionalString(raw, "historyBindingId");
  const trackingScopeId = optionalString(raw, "trackingScopeId");
  const window: unknown = raw["window"];
  let temporal: unknown = { claim: "full-history" };
  if (requirement.temporalClaim === "full-history") {
    if (window !== undefined) throw new Error("A full-history feature has no window");
  } else {
    if (window !== undefined && (typeof window !== "object" || window === null || Array.isArray(window))) throw new Error("Invalid window");
    const points = (window ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(points)) {
      if (!WINDOW_KEYS.has(key)) throw new Error(`Unknown window field: ${key}`);
    }
    temporal = { claim: "windowed", ...(points["from"] === undefined ? {} : { from: points["from"] }), ...(points["through"] === undefined ? {} : { through: points["through"] }) };
  }
  const assessed = await assessor.assess({
    workspaceId,
    ...(historyBindingId === undefined ? {} : { historyBindingId }),
    ...(trackingScopeId === undefined ? {} : { trackingScopeId }),
    scope: request.scope,
    claim: requirement.spatialClaim,
    temporal,
  });
  if (assessed.status !== "assessed") return assessed;
  const shortfalls: Shortfall[] = [];
  if (SPATIAL_RANK[assessed.scopeCompleteness] < SPATIAL_RANK[requirement.minSpatial]) shortfalls.push("spatial");
  if (TEMPORAL_RANK[assessed.temporalCompleteness] < TEMPORAL_RANK[requirement.minTemporal]) shortfalls.push("temporal");
  return { ...assessed, requirement, satisfied: shortfalls.length === 0, shortfalls };
}
