// G8.2 include/exclude plans. See docs/design/SURFACE_g8-2-include-exclude-plans.md.

import { buildOperationPlan, parseOperationPlan, serializeOperationPlan, type OperationPlan } from "../contracts/operation-plan.js";
import { guardedCommit, type Observation } from "../contracts/operation-precondition-engine.js";
import type { CborValue } from "../echo/canonical-cbor.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { createHistoryBindingService, isBinding } from "./history-binding.js";
import {
  createMutationJournal,
  type ProbeOutcome,
  type RefusalReason,
} from "./mutation-journal.js";
import type { OperationExecutor } from "./operation-commit.js";
import {
  ExclusionRegistryQuarantinedError,
  createRecordRepositories,
  type RecordRepositories,
} from "./record-repositories.js";
import {
  RecordGenerationConflictError,
  createRecordStore,
  type RecordStore,
} from "./record-store.js";

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const REGISTRY_FENCE = "exclusions/workspaces.json";
const KEY_PREFIX = "exclusion-lifecycle/";
const EXCLUSION_TARGET = /^exclusion\/(ws_[0-9a-f]{32})$/;
const BINDING_TARGET = /^binding\/(hb_[0-9a-f]{32})$/;

export type ExclusionPhase = "plan" | "commit" | "disclose";
export type ExclusionKind = "exclude" | "include";

export interface ExclusionLifecycleHooks {
  /** Test seams. The first two run around the registry compare-and-set; `beforePause` runs per binding. */
  readonly beforeRegistryWrite?: () => void | Promise<void>;
  readonly afterRegistryWrite?: () => void | Promise<void>;
  readonly beforePause?: (historyBindingId: string) => void | Promise<void>;
}

export interface ExclusionLifecycleOptions {
  readonly root: string;
  readonly now: () => Date;
  readonly ttlMs?: number;
  /** Audience the host's approval token must name; defaults to `graft-daemon`. */
  readonly approvalAudience?: string;
  /**
   * Host authority check. Called before planning and committing, and again before any
   * refusal that reveals store state. Absent means the host has already authorized the caller.
   */
  readonly authorize?: (workspaceId: string, phase: ExclusionPhase) => boolean | Promise<boolean>;
  /** Test seam: the store the journal writes through. */
  readonly journalStore?: RecordStore;
  readonly hooks?: ExclusionLifecycleHooks;
}

export type PlanRefusal =
  | "MALFORMED_INPUT"
  | "UNAUTHORIZED"
  | "ALREADY_EXCLUDED"
  | "NOT_EXCLUDED"
  | "EXCLUSION_UNREADABLE"
  | "BINDING_UNREADABLE"
  | "PLAN_REJECTED";

export type ExclusionPlanOutcome =
  | { readonly status: "planned"; readonly plan: OperationPlan }
  | { readonly status: "refused"; readonly reason: PlanRefusal };

export type ExclusionCommitRefusal =
  | RefusalReason
  | "UNAUTHORIZED"
  | "PLAN_NOT_EXCLUSION"
  | "EXCLUSION_UNREADABLE"
  | "BINDING_UNREADABLE";

export type ExclusionCommitOutcome =
  | {
    readonly status: "committed" | "partial";
    readonly replayed: boolean;
    readonly operation: ExclusionKind;
    readonly excluded: boolean;
    readonly paused: readonly string[];
    readonly failed: readonly string[];
  }
  | { readonly status: "refused"; readonly reason: ExclusionCommitRefusal; readonly changed?: readonly string[]; readonly detail?: string };

export interface ExclusionReconcileReport {
  readonly committed: readonly string[];
  readonly aborted: readonly string[];
  readonly quarantined: readonly string[];
  readonly corrupt: readonly string[];
}

export interface ExclusionLifecycle {
  /** Read-only: nothing is written, and no invalid record is moved aside. */
  planExclude(input: unknown): Promise<ExclusionPlanOutcome>;
  planInclude(input: unknown): Promise<ExclusionPlanOutcome>;
  commit(input: { readonly plan: OperationPlan; readonly idempotencyKey: string }): Promise<ExclusionCommitOutcome>;
  reconcile(): Promise<ExclusionReconcileReport>;
}

type BindingLifecycle = "active" | "paused";
interface BindingFacts {
  readonly generation: number;
  readonly lifecycle: BindingLifecycle;
}
interface Snapshot {
  readonly registryGeneration: number;
  readonly excluded: boolean;
  readonly bindings: ReadonlyMap<string, BindingFacts>;
}
interface Subject {
  readonly operation: ExclusionKind;
  readonly workspaceId: string;
  readonly bindingIds: readonly string[];
}
interface Result {
  readonly operation: ExclusionKind;
  readonly excluded: boolean;
  readonly paused: readonly string[];
  readonly failed: readonly string[];
}
interface Shape {
  readonly kind: ExclusionKind;
  readonly registryGeneration: number;
  readonly bindingIds: readonly string[];
}

class UnreadableSignal extends Error {
  constructor(readonly reason: "EXCLUSION_UNREADABLE" | "BINDING_UNREADABLE") {
    super(reason);
  }
}
class StalePlanSignal extends Error {}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const hasExactKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Reflect.ownKeys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
};

const isTyped = (v: unknown, kind: IdKind): v is string => {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
};

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
const byCodeUnit = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

interface PlanInput {
  readonly workspaceId: string;
  readonly incarnationId: string;
}

/**
 * Copies the caller's `{ workspaceId, incarnationId }` once into a fresh object. Only own data
 * properties count; accessors are refused without being invoked, and an own `__proto__` key
 * is an unknown field like any other.
 */
function copyInput(raw: unknown): PlanInput | undefined {
  if (!isPlain(raw)) return undefined;
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 2) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of keys) {
    if (key !== "workspaceId" && key !== "incarnationId") return undefined;
    const d = Object.getOwnPropertyDescriptor(raw, key);
    if (d === undefined || !("value" in d) || d.enumerable !== true || typeof d.value !== "string") return undefined;
    Object.defineProperty(out, key, { value: d.value, enumerable: true, writable: true, configurable: true });
  }
  const workspaceId = out["workspaceId"];
  const incarnationId = out["incarnationId"];
  if (!isTyped(workspaceId, "workspace") || !isTyped(incarnationId, "incarnation")) return undefined;
  return { workspaceId, incarnationId };
}

const bindingPath = (workspaceId: string, id: string): string => `workspaces/${workspaceId}/history-bindings/${id}.json`;

export function createExclusionLifecycle(options: ExclusionLifecycleOptions): ExclusionLifecycle {
  const { now, hooks } = options;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const audience = options.approvalAudience ?? "graft-daemon";
  const store = createRecordStore({ root: options.root });
  const repos: RecordRepositories = createRecordRepositories(store);
  const bindings = createHistoryBindingService(repos, now);

  const authorized = async (workspaceId: string, phase: ExclusionPhase): Promise<boolean> =>
    options.authorize === undefined ? true : (await options.authorize(workspaceId, phase)) === true;

  /** Read-only registry read: an unreadable registry is never treated as empty. */
  async function readRegistry(workspaceId: string): Promise<{ generation: number; excluded: boolean }> {
    try {
      const read = await repos.exclusions.get({ quarantine: false });
      if (read.status === "quarantined") throw new UnreadableSignal("EXCLUSION_UNREADABLE");
      if (read.status === "absent") return { generation: 0, excluded: false };
      return { generation: read.generation, excluded: read.data.excludedWorkspaceIds.includes(workspaceId) };
    } catch (error: unknown) {
      if (error instanceof ExclusionRegistryQuarantinedError) throw new UnreadableSignal("EXCLUSION_UNREADABLE");
      throw error;
    }
  }

  /** Read-only binding read: each record must parse as a binding and match the key it was read by. */
  async function readBindings(workspaceId: string): Promise<ReadonlyMap<string, BindingFacts>> {
    const listed = await repos.historyBindingIds(workspaceId);
    if (listed.quarantined.length > 0) throw new UnreadableSignal("BINDING_UNREADABLE");
    const out = new Map<string, BindingFacts>();
    for (const id of listed.ids) {
      const read = await store.read(
        bindingPath(workspaceId, id),
        (v: unknown): v is { lifecycle: BindingLifecycle } =>
          isBinding(v) && v.workspaceId === workspaceId && v.historyBindingId === id,
        { failClosedOnQuarantine: true, quarantine: false },
      );
      if (read.status !== "ok") throw new UnreadableSignal("BINDING_UNREADABLE");
      out.set(id, { generation: read.generation, lifecycle: read.data.lifecycle });
    }
    return out;
  }

  async function snapshot(workspaceId: string): Promise<Snapshot> {
    const registry = await readRegistry(workspaceId);
    return { registryGeneration: registry.generation, excluded: registry.excluded, bindings: await readBindings(workspaceId) };
  }

  const bindingFacts = (snap: Snapshot): Record<string, CborValue> => {
    const out: Record<string, CborValue> = {};
    for (const id of [...snap.bindings.keys()].sort(byCodeUnit)) {
      const facts = snap.bindings.get(id);
      if (facts !== undefined) out[id] = { generation: facts.generation, lifecycle: facts.lifecycle };
    }
    return out;
  };

  const activeIds = (snap: Snapshot): string[] =>
    [...snap.bindings.entries()].filter(([, f]) => f.lifecycle === "active").map(([id]) => id).sort(byCodeUnit);

  /** Refusals that reveal store state are only returned to a caller who is still authorized. */
  async function revealing<T>(
    workspaceId: string,
    refusal: T,
    unauthorized: T,
  ): Promise<T> {
    return (await authorized(workspaceId, "disclose")) ? refusal : unauthorized;
  }

  async function plan(kind: ExclusionKind, raw: unknown): Promise<ExclusionPlanOutcome> {
    const input = copyInput(raw);
    if (input === undefined) return { status: "refused", reason: "MALFORMED_INPUT" };
    const { workspaceId, incarnationId } = input;
    const refusal = (reason: PlanRefusal): ExclusionPlanOutcome => ({ status: "refused", reason });
    const unauthorized = refusal("UNAUTHORIZED");
    if (!(await authorized(workspaceId, "plan"))) return unauthorized;
    let snap: Snapshot;
    try {
      snap = await snapshot(workspaceId);
    } catch (error: unknown) {
      if (!(error instanceof UnreadableSignal)) throw error;
      return revealing(workspaceId, refusal(error.reason), unauthorized);
    }
    if (kind === "exclude" && snap.excluded) {
      return revealing(workspaceId, refusal("ALREADY_EXCLUDED"), unauthorized);
    }
    if (kind === "include" && !snap.excluded) {
      return revealing(workspaceId, refusal("NOT_EXCLUDED"), unauthorized);
    }
    const bindingTargets = (ids: readonly string[]): string[] => ids.map((id) => `binding/${id}`);
    const targets = [`exclusion/${workspaceId}`, ...(kind === "exclude" ? bindingTargets(activeIds(snap)) : [])];
    const created = now();
    const built = buildOperationPlan({
      operation: kind,
      workspaceId,
      incarnationId,
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + ttlMs).toISOString(),
      preconditions: {
        exclusionRegistryGeneration: snap.registryGeneration,
        excluded: snap.excluded,
        bindings: bindingFacts(snap),
      },
      effects: {
        targets,
        writeTargets: targets,
        targetRepoMutation: false,
        retainedArtifacts: bindingTargets([...snap.bindings.keys()]),
      },
      residualRecords: [],
      approval: { scope: kind === "exclude" ? "workspace_exclude" : "workspace_include", audience },
    });
    if (!built.ok) return { status: "refused", reason: "PLAN_REJECTED" };
    return { status: "planned", plan: built.plan };
  }

  /** The reviewed plan must be a well-formed exclude or include of exactly this layout. */
  function planShape(p: OperationPlan): Shape | undefined {
    if (p.operation !== "exclude" && p.operation !== "include") return undefined;
    if (p.effects.targetRepoMutation || !isTyped(p.workspaceId, "workspace") || !isTyped(p.incarnationId, "incarnation")) return undefined;
    const { targets, writeTargets } = p.effects;
    if (writeTargets.length !== targets.length || !writeTargets.every((t, i) => t === targets[i])) return undefined;
    const pre = p.preconditions;
    if (!hasExactKeys(pre, ["exclusionRegistryGeneration", "excluded", "bindings"])) return undefined;
    const generation = pre["exclusionRegistryGeneration"];
    const facts = pre["bindings"];
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return undefined;
    if (pre["excluded"] !== (p.operation === "include") || !isPlain(facts)) return undefined;
    const active: string[] = [];
    for (const id of Object.keys(facts)) {
      const f = facts[id];
      if (!isTyped(id, "historyBinding") || !isPlain(f) || !hasExactKeys(f, ["generation", "lifecycle"])) return undefined;
      const g = f["generation"];
      if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 0) return undefined;
      if (f["lifecycle"] === "active") active.push(id);
      else if (f["lifecycle"] !== "paused") return undefined;
    }
    active.sort(byCodeUnit);
    const want = [`exclusion/${p.workspaceId}`, ...(p.operation === "exclude" ? active.map((id) => `binding/${id}`) : [])];
    if (targets.length !== want.length || !targets.every((t) => want.includes(t))) return undefined;
    const retained = p.effects.retainedArtifacts;
    const ids = Object.keys(facts).sort(byCodeUnit).map((id) => `binding/${id}`);
    if (retained.length !== ids.length || !retained.every((t, i) => t === ids[i])) return undefined;
    return { kind: p.operation, registryGeneration: generation, bindingIds: p.operation === "exclude" ? active : [] };
  }

  async function observe(p: OperationPlan): Promise<Observation> {
    const snap = await snapshot(p.workspaceId);
    return {
      workspaceId: p.workspaceId,
      incarnationId: p.incarnationId,
      targets: [`exclusion/${p.workspaceId}`, ...(p.operation === "exclude" ? activeIds(snap).map((id) => `binding/${id}`) : [])],
      preconditions: {
        exclusionRegistryGeneration: snap.registryGeneration,
        excluded: snap.excluded,
        bindings: bindingFacts(snap),
      },
    };
  }

  const journal = createMutationJournal({
    store: options.journalStore ?? store,
    fenceReader: async (resource) => {
      if (resource !== REGISTRY_FENCE) throw new UnreadableSignal("EXCLUSION_UNREADABLE");
      const read = await repos.exclusions.get({ quarantine: false });
      if (read.status === "quarantined") throw new UnreadableSignal("EXCLUSION_UNREADABLE");
      return read.status === "ok" ? read.generation : 0;
    },
    now,
  });

  async function pauseAll(workspaceId: string, ids: readonly string[]): Promise<{ paused: string[]; failed: string[] }> {
    const paused: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        await hooks?.beforePause?.(id);
        await bindings.pause({ workspaceId, historyBindingId: id }, "operator");
        paused.push(id);
      } catch {
        failed.push(id);
      }
    }
    return { paused, failed };
  }

  const isResult = (v: unknown, kind: ExclusionKind): v is Result =>
    isPlain(v) && hasExactKeys(v, ["operation", "excluded", "paused", "failed"])
    && v["operation"] === kind && v["excluded"] === (kind === "exclude")
    && isStringArray(v["paused"]) && isStringArray(v["failed"]);

  async function commit(input: { readonly plan: OperationPlan; readonly idempotencyKey: string }): Promise<ExclusionCommitOutcome> {
    const key: unknown = input.idempotencyKey;
    if (typeof key !== "string" || key === "") throw new TypeError("Idempotency key must be a non-empty string");
    // The caller's plan is read once, as bytes; only the re-parsed copy is used below.
    let reviewed: OperationPlan | undefined;
    try {
      const parsed = parseOperationPlan(serializeOperationPlan(input.plan));
      reviewed = parsed.ok ? parsed.plan : undefined;
    } catch {
      reviewed = undefined;
    }
    const shape = reviewed === undefined ? undefined : planShape(reviewed);
    if (reviewed === undefined || shape === undefined) return { status: "refused", reason: "PLAN_NOT_EXCLUSION" };
    const p = reviewed;
    const unauthorized: ExclusionCommitOutcome = { status: "refused", reason: "UNAUTHORIZED" };
    if (!(await authorized(p.workspaceId, "commit"))) return unauthorized;
    const refuse = (outcome: ExclusionCommitOutcome): Promise<ExclusionCommitOutcome> =>
      outcome.status === "refused" ? revealing(p.workspaceId, outcome, unauthorized) : Promise.resolve(outcome);

    let stale: readonly string[] | undefined;
    try {
      const subject: Subject = { operation: shape.kind, workspaceId: p.workspaceId, bindingIds: shape.bindingIds };
      const executed = await journal.execute({
        idempotencyKey: `${KEY_PREFIX}${key}`,
        plan: p,
        fence: { resource: REGISTRY_FENCE, generation: shape.registryGeneration },
        subject,
        apply: async (ctx) => {
          const guarded = await guardedCommit(p, () => observe(p), async (): Promise<Result> => {
            await hooks?.beforeRegistryWrite?.();
            try {
              if (shape.kind === "exclude") {
                await repos.exclusions.exclude(p.workspaceId, { expectedGeneration: ctx.fence.generation });
              } else {
                await repos.exclusions.include(p.workspaceId, { expectedGeneration: ctx.fence.generation });
              }
            } catch (error: unknown) {
              if (error instanceof RecordGenerationConflictError) {
                stale = ["precondition:exclusionRegistryGeneration"];
                throw new StalePlanSignal("registry moved");
              }
              throw error;
            }
            await hooks?.afterRegistryWrite?.();
            // Include touches nothing else: it never resumes a binding.
            const done = shape.kind === "exclude" ? await pauseAll(p.workspaceId, shape.bindingIds) : { paused: [], failed: [] };
            return { operation: shape.kind, excluded: shape.kind === "exclude", paused: done.paused, failed: done.failed };
          }, now());
          if (!guarded.ok) {
            stale = guarded.changed;
            throw new StalePlanSignal("stale plan");
          }
          return guarded.value;
        },
      });
      if (executed.status === "refused") {
        if (stale !== undefined) return await refuse({ status: "refused", reason: "OPERATION_PLAN_STALE", changed: [...stale] });
        return await refuse({
          status: "refused",
          reason: executed.reason,
          ...(executed.detail === undefined ? {} : { detail: executed.detail }),
        });
      }
      const result: unknown = executed.result;
      if (!isResult(result, shape.kind)) {
        return await refuse({ status: "refused", reason: "OPERATION_QUARANTINED", detail: "stored result is malformed" });
      }
      return {
        status: result.failed.length === 0 ? "committed" : "partial",
        replayed: executed.replayed,
        operation: result.operation,
        excluded: result.excluded,
        paused: [...result.paused],
        failed: [...result.failed],
      };
    } catch (error: unknown) {
      if (error instanceof UnreadableSignal) return refuse({ status: "refused", reason: error.reason });
      if (error instanceof ExclusionRegistryQuarantinedError) return refuse({ status: "refused", reason: "EXCLUSION_UNREADABLE" });
      throw error;
    }
  }

  const isSubject = (v: unknown): v is Subject =>
    isPlain(v) && hasExactKeys(v, ["operation", "workspaceId", "bindingIds"])
    && (v["operation"] === "exclude" || v["operation"] === "include")
    && isTyped(v["workspaceId"], "workspace")
    && isStringArray(v["bindingIds"]) && v["bindingIds"].every((id) => isTyped(id, "historyBinding"));

  async function probe(record: { fence: { resource: string; generation: number }; subject?: unknown }): Promise<ProbeOutcome> {
    if (record.fence.resource !== REGISTRY_FENCE || !isSubject(record.subject)) return { outcome: "indeterminate" };
    const { operation, workspaceId, bindingIds } = record.subject;
    const registry = await readRegistry(workspaceId);
    if (registry.generation === record.fence.generation) return { outcome: "not-applied" };
    if (registry.generation !== record.fence.generation + 1) return { outcome: "indeterminate" };
    // One change landed. It is ours only when the workspace is in the state this plan intended.
    if (registry.excluded !== (operation === "exclude")) return { outcome: "not-applied" };
    const done = operation === "exclude" ? await pauseAll(workspaceId, bindingIds) : { paused: [], failed: [] };
    return {
      outcome: "applied",
      result: { operation, excluded: operation === "exclude", paused: done.paused, failed: done.failed } satisfies Result,
    };
  }

  return {
    planExclude: (input) => plan("exclude", input),
    planInclude: (input) => plan("include", input),
    commit,
    async reconcile() {
      const report = await journal.reconcile((record) => probe(record));
      return {
        committed: [...report.committed],
        aborted: [...report.aborted],
        quarantined: [...report.quarantined],
        corrupt: [...report.corrupt],
      };
    },
  };
}

/** The executor pair the G5.7 commit engine takes for `exclude` and `include`. */
export function createExclusionExecutors(
  lifecycle: ExclusionLifecycle,
): { readonly exclude: OperationExecutor; readonly include: OperationExecutor } {
  const executorFor = (kind: ExclusionKind): OperationExecutor => ({
    async commit({ plan, idempotencyKey }) {
      const operation = Object.hasOwn(plan, "operation") ? plan.operation : undefined;
      if (operation !== kind) return { status: "refused", reason: "PLAN_NOT_EXCLUSION" };
      const out = await lifecycle.commit({ plan, idempotencyKey });
      if (out.status === "refused") {
        return {
          status: "refused",
          reason: out.reason,
          ...(out.changed === undefined ? {} : { detail: out.changed.join(",") }),
          ...(out.changed === undefined && out.detail !== undefined ? { detail: out.detail } : {}),
        };
      }
      return {
        status: "committed",
        replayed: out.replayed,
        result: {
          outcome: out.status,
          operation: out.operation,
          excluded: out.excluded,
          paused: [...out.paused],
          failed: [...out.failed],
        },
      };
    },
    reconcile: () => lifecycle.reconcile(),
  });
  return { exclude: executorFor("exclude"), include: executorFor("include") };
}
