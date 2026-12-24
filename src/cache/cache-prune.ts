// Exact cache-prune consumer (G5.6).
//
// Plans a prune of incarnation cache artifacts without mutating anything, then
// commits it through the G5.4 journal so the commit deletes precisely the
// reviewed set. See docs/design/SURFACE_g5-6-exact-cache-prune.md.

import { buildOperationPlan, type OperationPlan, type PlanRejection } from "../contracts/operation-plan.js";
import { guardedCommit, type Observation } from "../contracts/operation-precondition-engine.js";
import { decodeTypedId } from "../identity/id-codec.js";
import { createIncarnationRecords } from "../mcp/incarnation-records.js";
import {
  createMutationJournal,
  type ProbeOutcome,
  type RefusalReason,
} from "../mcp/mutation-journal.js";
import {
  RecordGenerationConflictError,
  RecordQuarantinedError,
  createRecordStore,
  type RecordStore,
} from "../mcp/record-store.js";
import { CACHE_KINDS, artifactPath, storedGuard, type CacheKind } from "./incarnation-cache.js";

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const ARTIFACT_FILE = /^(art_[0-9a-f]{32})\.json$/;
const ARTIFACT_QUARANTINE = /^(art_[0-9a-f]{32})\.json\.quarantine\./;
const ARTIFACT_ID = /^art_[0-9a-f]{32}$/;
const TARGET = /^cache\/(outlines|documents|maps)\/(art_[0-9a-f]{32})$/;
const FENCE_RESOURCE = /^workspaces\/([^/]+)\/incarnations\/([^/]+)\/cache\/prune-fence\.json$/;
const ownsFence = (resource: string): boolean => resource.endsWith("/cache/prune-fence.json");
const KEY_PREFIX = "cache-prune/";

export interface PruneHooks {
  /** Test seams. `beforeRemove` runs inside the per-target failure boundary; the others propagate. */
  readonly beforeFenceBump?: () => void | Promise<void>;
  readonly afterFenceBump?: () => void | Promise<void>;
  readonly beforeRemove?: (target: string) => void | Promise<void>;
  readonly afterRemove?: (target: string) => void | Promise<void>;
}

export interface CachePrunerOptions {
  readonly root: string;
  readonly now: () => Date;
  readonly ttlMs?: number;
  /** Audience the host's approval token must name; defaults to `graft-daemon`. */
  readonly approvalAudience?: string;
  /** Test seam: the store the journal writes through. */
  readonly journalStore?: RecordStore;
  readonly hooks?: PruneHooks;
}

export interface PruneSelection {
  readonly kinds?: readonly CacheKind[];
  readonly artifactIds?: readonly string[];
  /** Exact `cache/<kind>/<artifact-id>` targets; one envelope may be cached under two kinds. */
  readonly targets?: readonly string[];
}

export type PlanOutcome =
  | { readonly status: "planned"; readonly plan: OperationPlan; readonly quarantined: readonly string[] }
  | { readonly status: "refused"; readonly reason: PlanRejection | "incarnation-not-attachable" | "FENCE_UNREADABLE" };

export type CommitRefusal = RefusalReason | "PLAN_NOT_CACHE_PRUNE" | "FENCE_UNREADABLE";

export type CommitOutcome =
  | {
    readonly status: "committed" | "partial";
    readonly replayed: boolean;
    readonly deleted: readonly string[];
    readonly failed: readonly string[];
  }
  | { readonly status: "refused"; readonly reason: CommitRefusal; readonly changed?: readonly string[]; readonly detail?: string };

export interface PruneReconcileReport {
  readonly committed: readonly string[];
  readonly aborted: readonly string[];
  readonly quarantined: readonly string[];
  readonly corrupt: readonly string[];
}

export interface CachePruner {
  /** Read-only apart from the store's own quarantine of a record that fails validation. */
  plan(input: { workspaceId: string; incarnationId: string; select: PruneSelection }): Promise<PlanOutcome>;
  commit(input: { plan: OperationPlan; idempotencyKey: string }): Promise<CommitOutcome>;
  reconcile(): Promise<PruneReconcileReport>;
}

interface FenceRecord {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly lastOperationId: string;
}
interface Subject {
  readonly targets: readonly string[];
  readonly generations: Readonly<Record<string, number>>;
}
interface PruneResult {
  readonly deleted: readonly string[];
  readonly failed: readonly string[];
}

class FenceUnreadableError extends Error {}
class StalePlanSignal extends Error {}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function hasExactKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function fenceGuard(workspaceId: string, incarnationId: string) {
  return (value: unknown): value is FenceRecord =>
    isPlainRecord(value)
    && hasExactKeys(value, ["workspaceId", "incarnationId", "lastOperationId"])
    && value["workspaceId"] === workspaceId
    && value["incarnationId"] === incarnationId
    && typeof value["lastOperationId"] === "string";
}

function isSubject(value: unknown): value is Subject {
  if (!isPlainRecord(value) || !hasExactKeys(value, ["targets", "generations"])) return false;
  const gens = value["generations"];
  return isStringArray(value["targets"])
    && isPlainRecord(gens)
    && Object.entries(gens).every(([k, g]) => TARGET.test(k) && Number.isSafeInteger(g));
}

function isPruneResult(value: unknown): value is PruneResult {
  return isPlainRecord(value) && hasExactKeys(value, ["deleted", "failed"])
    && isStringArray(value["deleted"]) && isStringArray(value["failed"]);
}

function fencePath(workspaceId: string, incarnationId: string): string {
  decodeTypedId(workspaceId, "workspace");
  decodeTypedId(incarnationId, "incarnation");
  return `workspaces/${workspaceId}/incarnations/${incarnationId}/cache/prune-fence.json`;
}

function targetPath(workspaceId: string, incarnationId: string, target: string): string {
  const m = TARGET.exec(target);
  if (m === null) throw new RangeError("Malformed prune target");
  return artifactPath(workspaceId, incarnationId, group(m, 1) as CacheKind, group(m, 2));
}

const byCodeUnit = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
function group(m: RegExpExecArray, i: number): string {
  const v = m[i];
  if (v === undefined) throw new RangeError("Missing match group");
  return v;
}

function generationOf(gens: Readonly<Record<string, number>>, target: string): number {
  const g = gens[target];
  if (g === undefined) throw new RangeError("No reviewed generation for target");
  return g;
}

const anything = (v: unknown): v is unknown => v !== undefined;

export function createCachePruner(options: CachePrunerOptions): CachePruner {
  const { root, now, hooks } = options;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const approvalAudience = options.approvalAudience ?? "graft-daemon";
  const store = createRecordStore({ root });
  const incarnations = createIncarnationRecords({ root });

  async function readFence(workspaceId: string, incarnationId: string): Promise<{ generation: number; lastOperationId: string | undefined }> {
    const rel = fencePath(workspaceId, incarnationId);
    const read = await store.read(rel, fenceGuard(workspaceId, incarnationId), { failClosedOnQuarantine: true });
    if (read.status === "quarantined") throw new FenceUnreadableError(read.reason);
    if (read.status === "absent") return { generation: 0, lastOperationId: undefined };
    return { generation: read.generation, lastOperationId: read.data.lastOperationId };
  }

  /** Remove at the reviewed generation; a record already gone counts as removed, a changed one throws. */
  async function removeExact(rel: string, generation: number): Promise<void> {
    try {
      await store.remove(rel, { expectedGeneration: generation });
    } catch (error: unknown) {
      if (!(error instanceof RecordGenerationConflictError)) throw error;
      const peek = await store.read(rel, anything, { failClosedOnQuarantine: true });
      if (peek.status !== "absent") throw error;
    }
  }

  const journal = createMutationJournal({
    store: options.journalStore ?? store,
    fenceReader: async (resource) => {
      const m = FENCE_RESOURCE.exec(resource);
      if (m === null) throw new FenceUnreadableError("unrecognized fence resource");
      return (await readFence(group(m, 1), group(m, 2))).generation;
    },
    now,
  });

  async function enumerate(workspaceId: string, incarnationId: string, select: PruneSelection) {
    const kinds = select.kinds ?? CACHE_KINDS;
    const only = select.artifactIds === undefined ? undefined : new Set(select.artifactIds);
    const exact = select.targets === undefined ? undefined : new Set(select.targets);
    const targets: string[] = [];
    const generations: Record<string, number> = {};
    const quarantined = new Set<string>();
    for (const kind of kinds) {
      const dir = `workspaces/${workspaceId}/incarnations/${incarnationId}/cache/${kind}`;
      const ids = new Set<string>();
      for (const name of await store.listNames(dir)) {
        const hit = ARTIFACT_FILE.exec(name) ?? ARTIFACT_QUARANTINE.exec(name);
        if (hit !== null) ids.add(group(hit, 1));
      }
      for (const id of [...ids].sort(byCodeUnit)) {
        if (only !== undefined && !only.has(id)) continue;
        const target = `cache/${kind}/${id}`;
        if (exact !== undefined && !exact.has(target)) continue;
        const read = await store.read(
          artifactPath(workspaceId, incarnationId, kind, id),
          storedGuard(workspaceId, incarnationId, id),
          { failClosedOnQuarantine: true },
        );
        if (read.status === "ok") {
          targets.push(target);
          generations[target] = read.generation;
        } else if (read.status === "quarantined") {
          quarantined.add(target);
        }
      }
    }
    return { targets, generations, quarantined: [...quarantined].sort(byCodeUnit) };
  }

  /** The reviewed plan must be a well-formed prune of exactly this layout, with every guard precondition present. */
  function planShape(plan: OperationPlan): { generations: Record<string, number> } | undefined {
    if (plan.operation !== "prune" || plan.effects.targetRepoMutation) return undefined;
    try {
      decodeTypedId(plan.workspaceId, "workspace");
      decodeTypedId(plan.incarnationId, "incarnation");
    } catch {
      return undefined;
    }
    const { targets, writeTargets } = plan.effects;
    if (targets.length === 0 || !targets.every((t) => TARGET.test(t))) return undefined;
    if (writeTargets.length !== targets.length || !writeTargets.every((t, i) => t === targets[i])) return undefined;
    const pre = plan.preconditions;
    const gens = pre["generations"];
    if (pre["incarnationAttachable"] !== true || !Number.isSafeInteger(pre["fenceGeneration"])) return undefined;
    if (!isPlainRecord(gens) || Object.keys(gens).length !== targets.length) return undefined;
    if (!targets.every((t) => Object.hasOwn(gens, t) && Number.isSafeInteger(gens[t]))) return undefined;
    return { generations: gens as Record<string, number> };
  }

  async function observe(plan: OperationPlan): Promise<Observation> {
    const present: string[] = [];
    const generations: Record<string, number> = {};
    for (const target of plan.effects.targets) {
      const m = TARGET.exec(target);
      if (m === null) continue;
      const read = await store.read(
        targetPath(plan.workspaceId, plan.incarnationId, target),
        storedGuard(plan.workspaceId, plan.incarnationId, group(m, 2)),
        { failClosedOnQuarantine: true },
      );
      if (read.status === "ok") {
        present.push(target);
        generations[target] = read.generation;
      }
    }
    return {
      workspaceId: plan.workspaceId,
      incarnationId: plan.incarnationId,
      targets: present,
      preconditions: {
        incarnationAttachable: await incarnations.canAttachDurableState(plan.workspaceId, plan.incarnationId),
        fenceGeneration: (await readFence(plan.workspaceId, plan.incarnationId)).generation,
        generations,
      },
    };
  }

  return {
    async plan(input) {
      const { workspaceId, incarnationId, select } = input;
      if (typeof workspaceId !== "string" || typeof incarnationId !== "string") throw new TypeError("Workspace and incarnation IDs must be strings");
      for (const kind of select.kinds ?? []) {
        if (!(CACHE_KINDS as readonly string[]).includes(kind)) throw new RangeError(`Unknown cache kind: ${kind}`);
      }
      for (const id of select.artifactIds ?? []) {
        if (typeof id !== "string") throw new TypeError("Artifact IDs must be strings");
        if (!ARTIFACT_ID.test(id)) throw new RangeError("Malformed artifact id");
      }
      for (const target of select.targets ?? []) {
        if (typeof target !== "string") throw new TypeError("Prune targets must be strings");
        if (!TARGET.test(target)) throw new RangeError("Malformed prune target");
      }
      fencePath(workspaceId, incarnationId);
      if (!(await incarnations.canAttachDurableState(workspaceId, incarnationId))) {
        return { status: "refused", reason: "incarnation-not-attachable" };
      }
      let fenceGeneration: number;
      try {
        fenceGeneration = (await readFence(workspaceId, incarnationId)).generation;
      } catch (error: unknown) {
        if (error instanceof FenceUnreadableError) return { status: "refused", reason: "FENCE_UNREADABLE" };
        throw error;
      }
      const found = await enumerate(workspaceId, incarnationId, select);
      const created = now();
      const built = buildOperationPlan({
        operation: "prune",
        workspaceId,
        incarnationId,
        createdAt: created.toISOString(),
        expiresAt: new Date(created.getTime() + ttlMs).toISOString(),
        preconditions: { incarnationAttachable: true, fenceGeneration, generations: found.generations },
        effects: { targets: found.targets, writeTargets: found.targets, targetRepoMutation: false, retainedArtifacts: [] },
        residualRecords: [],
        approval: { scope: "workspace_prune", audience: approvalAudience },
      });
      if (!built.ok) return { status: "refused", reason: built.reason };
      return { status: "planned", plan: built.plan, quarantined: found.quarantined };
    },

    async commit({ plan, idempotencyKey }) {
      if (typeof idempotencyKey !== "string" || idempotencyKey === "") throw new TypeError("Idempotency key must be a non-empty string");
      const shape = planShape(plan);
      if (shape === undefined) return { status: "refused", reason: "PLAN_NOT_CACHE_PRUNE" };
      const fenceRel = fencePath(plan.workspaceId, plan.incarnationId);
      const subject: Subject = { targets: plan.effects.targets, generations: shape.generations };
      let stale: readonly string[] | undefined;
      try {
        const executed = await journal.execute({
          idempotencyKey: `${KEY_PREFIX}${idempotencyKey}`,
          plan,
          fence: { resource: fenceRel, generation: plan.preconditions["fenceGeneration"] as number },
          subject,
          apply: async (ctx) => {
            const guarded = await guardedCommit(plan, () => observe(plan), async () => {
              await hooks?.beforeFenceBump?.();
              await store.write(
                fenceRel,
                { workspaceId: plan.workspaceId, incarnationId: plan.incarnationId, lastOperationId: ctx.operationId },
                { expectedGeneration: ctx.fence.generation, failClosedOnQuarantine: true },
              );
              await hooks?.afterFenceBump?.();
              const deleted: string[] = [];
              const failed: string[] = [];
              for (const target of plan.effects.targets) {
                try {
                  await hooks?.beforeRemove?.(target);
                  await removeExact(targetPath(plan.workspaceId, plan.incarnationId, target), generationOf(shape.generations, target));
                  deleted.push(target);
                } catch {
                  failed.push(target);
                }
                await hooks?.afterRemove?.(target);
              }
              return { deleted, failed } satisfies PruneResult;
            }, now());
            if (!guarded.ok) {
              stale = guarded.changed;
              throw new StalePlanSignal("stale plan");
            }
            return guarded.value;
          },
        });
        if (executed.status === "refused") {
          if (stale !== undefined) return { status: "refused", reason: "OPERATION_PLAN_STALE", changed: stale };
          return {
            status: "refused",
            reason: executed.reason,
            ...(executed.detail === undefined ? {} : { detail: executed.detail }),
          };
        }
        if (!isPruneResult(executed.result)) return { status: "refused", reason: "OPERATION_QUARANTINED", detail: "stored result is malformed" };
        const { deleted, failed } = executed.result;
        return { status: failed.length === 0 ? "committed" : "partial", replayed: executed.replayed, deleted, failed };
      } catch (error: unknown) {
        if (error instanceof FenceUnreadableError || error instanceof RecordQuarantinedError) {
          return { status: "refused", reason: "FENCE_UNREADABLE" };
        }
        throw error;
      }
    },

    async reconcile() {
      return journal.reconcile(async (record): Promise<ProbeOutcome> => {
        const m = FENCE_RESOURCE.exec(record.fence.resource);
        if (m === null || !isSubject(record.subject)) return { outcome: "indeterminate" };
        const workspaceId = group(m, 1);
        const incarnationId = group(m, 2);
        if (fencePath(workspaceId, incarnationId) !== record.fence.resource) return { outcome: "indeterminate" };
        const fence = await readFence(workspaceId, incarnationId);
        if (fence.generation === record.fence.generation) return { outcome: "not-applied" };
        if (fence.generation !== record.fence.generation + 1 || fence.lastOperationId !== record.operationId) {
          return { outcome: "indeterminate" };
        }
        // Our own bump landed: finish the reviewed set, and only that set.
        const { targets, generations } = record.subject;
        for (const target of targets) {
          const gen = generations[target];
          if (gen === undefined) return { outcome: "indeterminate" };
          await removeExact(targetPath(workspaceId, incarnationId, target), gen);
        }
        return { outcome: "applied", result: { deleted: [...targets], failed: [] } };
      }, { owns: ownsFence });
    },
  };
}
