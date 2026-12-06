// Canonical operation plan for the managed workspace store (G5.1).
//
// Pure and deterministic: no I/O, and the clock is a parameter. See
// docs/design/SURFACE_g5-1-canonical-operation-plan.md.

import { sha256Hex } from "./sha256.js";
import { decodeCanonicalCbor, encodeCanonicalCbor, type CborValue } from "../echo/canonical-cbor.js";
import { deriveTypedId } from "../identity/id-codec.js";

export const OPERATIONS = [
  "track", "include", "exclude", "prune", "purge-history", "forget", "relink", "delete-target",
] as const;
export type OperationKind = (typeof OPERATIONS)[number];

const DESTRUCTIVE: ReadonlySet<string> = new Set(["purge-history", "forget", "prune", "relink", "delete-target"]);

export interface ResidualRecord {
  readonly kind: string;
  readonly retentionDays: number;
  readonly containsAbsolutePaths: boolean;
}

export interface PlanEffects {
  /** Exact resource targets the commit may touch; the reviewed set. */
  readonly targets: readonly string[];
  readonly writeTargets: readonly string[];
  readonly targetRepoMutation: boolean;
  readonly retainedArtifacts: readonly string[];
}

export interface OperationPlanInput {
  readonly operation: string;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly preconditions: Readonly<Record<string, CborValue>>;
  readonly effects: PlanEffects;
  readonly residualRecords: readonly ResidualRecord[];
  /** Excluded from the digest; bound to it by the approval adapter (G5.2). */
  readonly approval: Readonly<Record<string, CborValue>>;
}

export interface OperationPlan extends Omit<OperationPlanInput, "operation"> {
  readonly operation: OperationKind;
  readonly planId: string;
  readonly planDigest: string;
}

export type PlanRejection =
  | "MALFORMED_PLAN"
  | "UNKNOWN_OPERATION"
  | "EMPTY_TARGET_SET"
  | "BAD_TIMESTAMP"
  | "BAD_EXPIRY"
  | "RESIDUAL_DISCLOSURE_REQUIRED"
  | "OPERATION_PLAN_STALE";

export type BuildResult =
  | { readonly ok: true; readonly plan: OperationPlan }
  | { readonly ok: false; readonly reason: PlanRejection; readonly detail?: string };

export type StaleResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "OPERATION_PLAN_STALE"; readonly detail: string };

const fail = (reason: PlanRejection, detail?: string): BuildResult =>
  detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };

const utf8 = (s: string): Buffer => Buffer.from(s, "utf8");

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => Buffer.compare(utf8(a), utf8(b)));
}

const MAX_CBOR_DEPTH = 64;

/** Depth-bounded, so a cyclic or hostile structure is rejected instead of overflowing the stack. */
function isCbor(value: unknown, depth = 0): value is CborValue {
  if (depth > MAX_CBOR_DEPTH) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.every((v) => isCbor(v, depth + 1));
  if (typeof value === "object") {
    return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every((v) => isCbor(v, depth + 1));
  }
  return false;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function canonicalTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
}

function digestBody(plan: Omit<OperationPlan, "planId" | "planDigest" | "approval">): CborValue {
  return plan as unknown as CborValue;
}

function computeDigest(body: Omit<OperationPlan, "planId" | "planDigest" | "approval">): string {
  const bytes = encodeCanonicalCbor(["graft-operation-plan", 1, digestBody(body)]);
  return `sha256:${sha256Hex(bytes)}`;
}

function planIdFor(digest: string): string {
  return deriveTypedId("operationPlan", ["graft-operation-plan-id", 1, digest]);
}

export function buildOperationPlan(input: unknown): BuildResult {
  if (!isRecord(input) || !isRecord(input["effects"]) || !isRecord(input["preconditions"]) || !isRecord(input["approval"])) {
    return fail("MALFORMED_PLAN");
  }
  const { operation, workspaceId, incarnationId, createdAt, expiresAt, preconditions, effects, residualRecords, approval } = input;
  if (typeof operation !== "string" || !(OPERATIONS as readonly string[]).includes(operation)) return fail("UNKNOWN_OPERATION");
  if (typeof workspaceId !== "string" || workspaceId === "" || typeof incarnationId !== "string" || incarnationId === "") {
    return fail("MALFORMED_PLAN", "ids");
  }
  const created = canonicalTime(createdAt);
  const expires = canonicalTime(expiresAt);
  if (created === null || expires === null) return fail("BAD_TIMESTAMP");
  if (expires <= created) return fail("BAD_EXPIRY");
  if (!isCbor(preconditions) || !isCbor(approval)) return fail("MALFORMED_PLAN", "cbor");

  const { targets, writeTargets, targetRepoMutation, retainedArtifacts } = effects;
  if (!isStringList(targets) || !isStringList(writeTargets) || !isStringList(retainedArtifacts) || typeof targetRepoMutation !== "boolean") {
    return fail("MALFORMED_PLAN", "effects");
  }
  if ([...targets, ...writeTargets, ...retainedArtifacts].some((s) => s === "")) return fail("MALFORMED_PLAN", "empty-string");
  if (targets.length === 0) return fail("EMPTY_TARGET_SET");
  const targetSet = new Set(targets);
  if (writeTargets.some((t) => !targetSet.has(t))) return fail("MALFORMED_PLAN", "write-targets-not-subset");

  if (residualRecords === undefined) {
    if (DESTRUCTIVE.has(operation)) return fail("RESIDUAL_DISCLOSURE_REQUIRED");
  }
  const residuals = residualRecords === undefined ? [] : residualRecords;
  if (!Array.isArray(residuals)) return fail("MALFORMED_PLAN", "residuals");
  const residualOut: ResidualRecord[] = [];
  for (const r of residuals as unknown[]) {
    if (!isRecord(r) || typeof r["kind"] !== "string" || r["kind"] === "" || typeof r["containsAbsolutePaths"] !== "boolean"
      || !Number.isSafeInteger(r["retentionDays"]) || (r["retentionDays"] as number) < 0) {
      return fail("MALFORMED_PLAN", "residual-record");
    }
    residualOut.push({ kind: r["kind"], retentionDays: r["retentionDays"] as number, containsAbsolutePaths: r["containsAbsolutePaths"] });
  }
  const residualKey = (r: ResidualRecord): string => `${r.kind}\0${String(r.retentionDays)}\0${r.containsAbsolutePaths ? "1" : "0"}`;
  const residualSorted = [...new Map(residualOut.map((r) => [residualKey(r), r])).entries()]
    .sort(([a], [b]) => Buffer.compare(utf8(a), utf8(b)))
    .map(([, r]) => r);

  const body = {
    operation: operation as OperationKind,
    workspaceId,
    incarnationId,
    createdAt: createdAt as string,
    expiresAt: expiresAt as string,
    preconditions: preconditions as Record<string, CborValue>,
    effects: {
      targets: sortedUnique(targets),
      writeTargets: sortedUnique(writeTargets),
      targetRepoMutation,
      retainedArtifacts: sortedUnique(retainedArtifacts),
    },
    residualRecords: residualSorted,
  };
  const planDigest = computeDigest(body);
  return { ok: true, plan: { ...body, approval: approval as Record<string, CborValue>, planId: planIdFor(planDigest), planDigest } };
}

/** Full plan (including digest and approval) as deterministic CBOR. */
export function serializeOperationPlan(plan: OperationPlan): Uint8Array {
  return encodeCanonicalCbor(plan as unknown as CborValue);
}

const PLAN_KEYS = [
  "operation", "workspaceId", "incarnationId", "createdAt", "expiresAt", "preconditions", "effects",
  "residualRecords", "approval", "planId", "planDigest",
];
const EFFECT_KEYS = ["targets", "writeTargets", "targetRepoMutation", "retainedArtifacts"];
const hasOnlyKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(o).every((k) => keys.includes(k));

/** Decode, rebuild from the fields, and require the claimed digest and ID to match. */
export function parseOperationPlan(bytes: Uint8Array): BuildResult {
  let decoded: CborValue;
  try {
    decoded = decodeCanonicalCbor(bytes);
  } catch {
    return fail("MALFORMED_PLAN", "cbor");
  }
  if (!isRecord(decoded)) return fail("MALFORMED_PLAN");
  const effects = decoded["effects"];
  if (!hasOnlyKeys(decoded, PLAN_KEYS) || !isRecord(effects) || !hasOnlyKeys(effects, EFFECT_KEYS)) {
    return fail("MALFORMED_PLAN", "unknown-key");
  }
  const rebuilt = buildOperationPlan(decoded);
  if (!rebuilt.ok) return rebuilt;
  if (decoded["planDigest"] !== rebuilt.plan.planDigest || decoded["planId"] !== rebuilt.plan.planId) {
    return fail("OPERATION_PLAN_STALE", "digest-mismatch");
  }
  return rebuilt;
}

export function checkPlanFresh(plan: OperationPlan, now: Date): StaleResult {
  return now.getTime() < Date.parse(plan.expiresAt)
    ? { ok: true }
    : { ok: false, reason: "OPERATION_PLAN_STALE", detail: "expired" };
}

/** The commit's actual target set must equal the reviewed set exactly. */
export function verifyPlanTargets(plan: OperationPlan, actual: readonly string[]): StaleResult {
  const want = plan.effects.targets;
  const got = sortedUnique(actual);
  const same = want.length === got.length && want.every((t, i) => t === got[i]);
  return same ? { ok: true } : { ok: false, reason: "OPERATION_PLAN_STALE", detail: "target-set-mismatch" };
}
