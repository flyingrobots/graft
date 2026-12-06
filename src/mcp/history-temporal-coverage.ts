import type { CoveragePoint, HistoryCoverage } from "./history-binding.js";

export type TemporalClaim = "windowed" | "full-history";
export type TemporalCompleteness = "complete" | "partial" | "insufficient" | "unknown";

export interface TemporalRequest {
  readonly claim: TemporalClaim;
  readonly from?: CoveragePoint | undefined;
  readonly through?: CoveragePoint | undefined;
}

export interface TemporalAssessRequest extends TemporalRequest {
  readonly coverage: HistoryCoverage;
}

const ASSESS_KEYS = new Set(["coverage", "claim", "from", "through"]);
const POINT_KEYS = new Set(["commit", "observedAt"]);
const COMMIT = /^[0-9a-zA-Z._-]{1,128}$/;

function isIso(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
}

export function checkPoint(point: unknown): CoveragePoint | undefined {
  if (point === undefined) return undefined;
  const bad = (): never => { throw new Error("Invalid coverage point"); };
  if (typeof point !== "object" || point === null || Array.isArray(point)) return bad();
  const record = point as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!POINT_KEYS.has(key)) return bad();
  const { commit, observedAt } = record;
  if (commit === undefined && observedAt === undefined) return bad();
  if (commit !== undefined && !(typeof commit === "string" && COMMIT.test(commit))) return bad();
  if (observedAt !== undefined && !isIso(observedAt)) return bad();
  return { ...(commit === undefined ? {} : { commit: commit }), ...(observedAt === undefined ? {} : { observedAt: observedAt }) };
}

type Order = "before" | "equal" | "after" | "unknown";

/** Only a provable order counts: timestamps order by time, commits only by equality. */
function order(a: CoveragePoint, b: CoveragePoint): Order {
  if (a.observedAt !== undefined && b.observedAt !== undefined) {
    const d = Date.parse(a.observedAt) - Date.parse(b.observedAt);
    return d < 0 ? "before" : d > 0 ? "after" : "equal";
  }
  if (a.commit !== undefined && a.commit === b.commit) return "equal";
  return "unknown";
}

const atOrBefore = (o: Order): boolean | undefined => (o === "unknown" ? undefined : o !== "after");

function windowed(coverage: HistoryCoverage, from: CoveragePoint | undefined, through: CoveragePoint | undefined): TemporalCompleteness {
  // An absent request point reaches the beginning of history or the latest the binding has.
  const startCovered = coverage.from === undefined ? true : from === undefined ? false : atOrBefore(order(coverage.from, from));
  const endCovered = through === undefined ? true : coverage.through === undefined ? undefined : atOrBefore(order(through, coverage.through));
  if (startCovered === true && endCovered === true) return "complete";
  // The window ends before coverage starts, or starts after coverage ends.
  if (coverage.from !== undefined && through !== undefined && order(through, coverage.from) === "before") return "insufficient";
  if (coverage.through !== undefined && from !== undefined && order(from, coverage.through) === "after") return "insufficient";
  if (startCovered === undefined || endCovered === undefined) return "unknown";
  return "partial";
}

/** Conservative: only continuous, provably covering history is complete. */
export function assessTemporal(request: TemporalAssessRequest): TemporalCompleteness {
  for (const key of Object.keys(request)) {
    if (!ASSESS_KEYS.has(key)) throw new Error(`Unknown temporal field: ${key}`);
  }
  const claim: string = request.claim;
  if (claim !== "windowed" && claim !== "full-history") throw new Error("Unknown temporal claim");
  const from = checkPoint(request.from);
  const through = checkPoint(request.through);
  if (claim === "full-history" && (from !== undefined || through !== undefined)) {
    throw new Error("Unknown temporal field: a full-history claim has no window");
  }
  if (from !== undefined && through !== undefined && order(through, from) === "before") {
    throw new Error("Invalid window: it ends before it starts");
  }
  const { coverage } = request;
  if (coverage.continuity === "unknown") return "unknown";
  const raw = claim === "full-history"
    ? (coverage.through === undefined ? "unknown" : coverage.from === undefined ? "complete" : "partial")
    : windowed(coverage, from, through);
  if (coverage.continuity === "gapped") return raw === "complete" || raw === "partial" ? "partial" : raw;
  return raw;
}

const REQUEST_KEYS = new Set(["claim", "from", "through"]);

/** Validate the caller's temporal request; the default is the strictest reading. */
export function parseTemporalRequest(value: unknown): TemporalRequest {
  if (value === undefined) return { claim: "full-history" };
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid temporal request");
  for (const key of Object.keys(value)) {
    if (!REQUEST_KEYS.has(key)) throw new Error(`Unknown temporal field: ${key}`);
  }
  const r = value as Record<string, unknown>;
  const claim: unknown = r["claim"];
  if (claim !== "windowed" && claim !== "full-history") throw new Error("Unknown temporal claim");
  const from = checkPoint(r["from"]);
  const through = checkPoint(r["through"]);
  return { claim, ...(from === undefined ? {} : { from }), ...(through === undefined ? {} : { through }) };
}
