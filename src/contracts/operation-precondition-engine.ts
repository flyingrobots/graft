// Precondition engine for the managed workspace store (G5.3).
//
// Rechecks the facts a reviewed plan was built on against state observed at
// commit time. Pure: the observation and the clock are parameters. See
// docs/design/SURFACE_g5-3-precondition-engine.md.

import type { OperationPlan } from "./operation-plan.js";
import { verifyPlanTargets } from "./operation-plan.js";
import { encodeCanonicalCbor, type CborValue } from "../echo/canonical-cbor.js";

export interface Observation {
  readonly workspaceId: string;
  readonly incarnationId: string;
  /** Resource targets the commit would touch right now. */
  readonly targets: readonly string[];
  /** Current value of each fact (scope, epoch, storage mode, generations, ...). */
  readonly preconditions: Readonly<Record<string, CborValue>>;
}

export type RecheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "OPERATION_PLAN_STALE"; readonly changed: readonly string[] };

export type GuardedResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: "OPERATION_PLAN_STALE"; readonly changed: readonly string[] };

function sameValue(a: unknown, b: unknown): boolean {
  try {
    const x = encodeCanonicalCbor(a as CborValue);
    const y = encodeCanonicalCbor(b as CborValue);
    return x.length === y.length && x.every((byte, i) => byte === y[i]);
  } catch {
    return false; // an unencodable observation is not a match
  }
}

const byCodeUnit = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function recheckPreconditions(plan: OperationPlan, observed: Observation, now: Date): RecheckResult {
  const changed: string[] = [];
  if (!(now.getTime() < Date.parse(plan.expiresAt))) changed.push("expired");
  if (observed.workspaceId !== plan.workspaceId) changed.push("workspaceId");
  if (observed.incarnationId !== plan.incarnationId) changed.push("incarnationId");
  for (const [key, want] of Object.entries(plan.preconditions)) {
    const have = Object.hasOwn(observed.preconditions, key) ? observed.preconditions[key] : undefined;
    if (have === undefined || !sameValue(want, have)) changed.push(`precondition:${key}`);
  }
  if (!verifyPlanTargets(plan, observed.targets).ok) changed.push("targets");
  return changed.length === 0
    ? { ok: true }
    : { ok: false, reason: "OPERATION_PLAN_STALE", changed: changed.sort(byCodeUnit) };
}

/**
 * Commit gate. Call it while holding the commit lock: the observation is read
 * and the mutation applied in one critical section, so a generation bump
 * between plan and commit is stale and `apply` never runs on stale state.
 */
export async function guardedCommit<T>(
  plan: OperationPlan,
  readObservation: () => Observation | Promise<Observation>,
  apply: () => T | Promise<T>,
  now: Date,
): Promise<GuardedResult<T>> {
  const result = recheckPreconditions(plan, await readObservation(), now);
  if (!result.ok) return result;
  return { ok: true, value: await apply() };
}
