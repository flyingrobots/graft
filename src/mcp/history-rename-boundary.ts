import { scopeAuthorizes } from "../contracts/workspace-scope-algebra.js";
import { checkRootRelativePath, normalizeScopeDescriptor } from "../contracts/workspace-scope.js";
import type { CoveragePoint } from "./history-binding.js";
import { checkPoint } from "./history-temporal-coverage.js";

/** The path as it existed during one span of the lineage. */
export interface LineageSegment {
  readonly path: string;
  readonly from?: CoveragePoint | undefined;
  readonly through?: CoveragePoint | undefined;
}

export interface TruncateLineageRequest {
  /** Newest first; a rename or copy is the step between adjacent segments. */
  readonly lineage: readonly LineageSegment[];
  /** The request view. */
  readonly view: unknown;
  /** The binding's tracking scope. */
  readonly tracked: unknown;
  /** Current deny/content policy; a throw or a non-boolean answer denies. */
  readonly isDenied?: ((path: string) => boolean) | undefined;
}

/** Deliberately carries no count, reason or hidden path. */
export interface TruncatedLineage {
  readonly segments: readonly LineageSegment[];
  readonly timeline: "complete" | "partial";
}

export const MAX_LINEAGE_SEGMENTS = 4096;
const REQUEST_KEYS = ["lineage", "view", "tracked", "isDenied"] as const;
const SEGMENT_KEYS = new Set(["path", "from", "through"]);
const MAX_DEPTH = 6;

/** Value of an own data property; accessors and inherited values are refused. */
function ownData(record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    if (key in record) throw new Error(`Inherited field: ${key}`);
    return undefined;
  }
  if (!("value" in descriptor)) throw new Error(`Accessor field: ${key}`);
  return descriptor.value;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Deep copy of plain data only: strings, booleans, finite numbers, arrays, plain objects. */
function plainCopy(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new Error("Value too deep");
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) out.push(plainCopy(ownData(value, String(i)), depth + 1));
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = plainCopy(ownData(value, key), depth + 1);
    return out;
  }
  throw new Error("Value is not plain data");
}

function readSegment(raw: unknown): LineageSegment {
  if (!isPlainRecord(raw)) throw new Error("Invalid lineage segment");
  for (const key of Object.keys(raw)) if (!SEGMENT_KEYS.has(key)) throw new Error(`Unknown segment field: ${key}`);
  const path = ownData(raw, "path");
  if (typeof path !== "string" || checkRootRelativePath(path) !== null) throw new Error("Invalid segment path");
  const from = checkPoint(plainCopyOrUndefined(ownData(raw, "from")));
  const through = checkPoint(plainCopyOrUndefined(ownData(raw, "through")));
  return { path, ...(from === undefined ? {} : { from }), ...(through === undefined ? {} : { through }) };
}

const plainCopyOrUndefined = (v: unknown): unknown => (v === undefined ? undefined : plainCopy(v));

function normalizedScope(value: unknown): unknown {
  const normal = normalizeScopeDescriptor(plainCopy(value));
  if (!normal.ok) throw new Error("Invalid scope");
  return normal.scope;
}

/** A path is a degenerate directory scope; only a provable containment authorizes it. */
function authorizes(scope: unknown, path: string): boolean {
  return scopeAuthorizes(scope, { root: "", include: [`${path}/**`], exclude: [] });
}

/**
 * Cut the lineage at the first segment outside the authorized scope. Older segments are dropped
 * even when visible again, so a hidden hop is never bridged.
 */
export function truncateLineage(request: TruncateLineageRequest): TruncatedLineage {
  if (!isPlainRecord(request)) throw new Error("Invalid request");
  for (const key of Object.keys(request)) {
    if (!(REQUEST_KEYS as readonly string[]).includes(key)) throw new Error(`Unknown request field: ${key}`);
  }
  // Snapshot every caller value once; nothing below touches the caller's objects again.
  const rawLineage = ownData(request, "lineage");
  const rawView = ownData(request, "view");
  const rawTracked = ownData(request, "tracked");
  const isDenied = ownData(request, "isDenied");
  if (isDenied !== undefined && typeof isDenied !== "function") throw new Error("Invalid isDenied");
  if (!Array.isArray(rawLineage)) throw new Error("Invalid lineage");
  if (rawLineage.length > MAX_LINEAGE_SEGMENTS) throw new Error("Lineage too long");
  const lineage: LineageSegment[] = [];
  for (let i = 0; i < rawLineage.length; i++) lineage.push(readSegment(ownData(rawLineage, String(i))));
  const view = normalizedScope(rawView);
  const tracked = normalizedScope(rawTracked);

  const denied = (path: string): boolean => {
    if (isDenied === undefined) return false;
    try {
      return (isDenied as (p: string) => unknown)(path) !== false;
    } catch {
      return true;
    }
  };

  const segments: LineageSegment[] = [];
  for (const segment of lineage) {
    if (!authorizes(view, segment.path) || !authorizes(tracked, segment.path) || denied(segment.path)) break;
    segments.push(segment);
  }
  return { segments, timeline: segments.length === lineage.length ? "complete" : "partial" };
}
