// Operation commit engine (G5.7): the one path every specialized mutation
// command runs through. See
// docs/design/SURFACE_g5-7-specialized-command-enforcement.md.

import {
  OPERATIONS,
  parseOperationPlan,
  type OperationKind,
  type OperationPlan,
} from "../contracts/operation-plan.js";
import { encodeCanonicalCbor, type CborValue } from "../echo/canonical-cbor.js";
import { decodeTypedId } from "../identity/id-codec.js";
import type { ApprovalAdapter, ApprovalRefusal } from "./approval-adapter.js";
import { RecordGenerationConflictError, RecordQuarantinedError, type RecordStore } from "./record-store.js";

const PLANS_DIR = "plans";
const CLAIMS_DIR = "commit-claims";
const APPROVAL_ID = /^[0-9a-f]{32}$/;
const MAX_DEPTH = 64;
const MAX_NODES = 100_000;

/** Specialized tool name to the one operation kind it may commit. */
export const SPECIALIZED_COMMANDS: ReadonlyMap<string, OperationKind> = new Map<string, OperationKind>([
  ["workspace_track", "track"],
  ["workspace_include", "include"],
  ["workspace_exclude", "exclude"],
  ["workspace_prune", "prune"],
  ["workspace_purge_history", "purge-history"],
  ["workspace_forget", "forget"],
  ["workspace_relink", "relink"],
]);

export interface ExecutorInput {
  readonly plan: OperationPlan;
  /** Derived from the plan ID: one plan, one key, so a retry replays. */
  readonly idempotencyKey: string;
}

export type ExecutorOutcome =
  | { readonly status: "committed"; readonly replayed: boolean; readonly result: unknown }
  | { readonly status: "refused"; readonly reason: string; readonly detail?: string };

export interface OperationExecutor {
  /** Idempotent by `idempotencyKey`; performs the generation-fenced, journaled mutation. */
  commit(input: ExecutorInput): Promise<ExecutorOutcome>;
  /** Startup repair of this executor's own prepared records. */
  reconcile?(): Promise<unknown>;
}

export type SubmitResult =
  | { readonly ok: true; readonly planId: string }
  | { readonly ok: false; readonly reason: "MALFORMED_PLAN" | "PLAN_UNREADABLE" | "PLAN_CONFLICT"; readonly detail?: string };

export type CommitRefusalReason =
  | "PLANLESS_MUTATION"
  | "MALFORMED_REQUEST"
  | "UNKNOWN_COMMAND"
  | "PLAN_NOT_FOUND"
  | "PLAN_UNREADABLE"
  | "CLAIM_UNREADABLE"
  | "ALIAS_OPERATION_MISMATCH"
  | "NO_EXECUTOR"
  | "EXECUTOR_REFUSED"
  | ApprovalRefusal;

export type CommitResult =
  | { readonly status: "committed"; readonly planId: string; readonly replayed: boolean; readonly result: unknown }
  | {
    readonly status: "refused";
    readonly reason: CommitRefusalReason;
    readonly executorReason?: string;
    readonly fields?: readonly string[];
  };

export interface OperationCommitEngineOptions {
  readonly store: RecordStore;
  readonly approvals: ApprovalAdapter;
  readonly now: () => Date;
  /** One executor per operation kind; a kind without one cannot be committed. */
  readonly executors: Readonly<Partial<Record<OperationKind, OperationExecutor>>>;
}

export interface OperationCommitEngine {
  /** Registers a reviewed plan by ID. Idempotent for an identical plan. */
  submitPlan(plan: unknown): Promise<SubmitResult>;
  /** The generic `workspace_commit_operation` entry. */
  commit(request: unknown): Promise<CommitResult>;
  /** A specialized tool: the same engine plus a check that the plan is of the tool's kind. */
  commitSpecialized(tool: unknown, request: unknown): Promise<CommitResult>;
  reconcile(): Promise<readonly { readonly operation: string; readonly report: unknown }[]>;
}

interface ClaimRecord {
  readonly planId: string;
  readonly planDigest: string;
  readonly approvalId: string;
  readonly claimedAt: string;
}

const refuse = (reason: CommitRefusalReason, extra: { executorReason?: string; fields?: readonly string[] } = {}): CommitResult => ({
  status: "refused", reason, ...extra,
});

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * Copies a value that crossed a trust boundary into fresh plain data, reading
 * each property exactly once. Rejects accessors, symbols, holes, non-plain
 * objects, cycles and anything past the depth or size bound.
 */
function copyPlain(value: unknown, budget: { n: number }, depth = 0): unknown {
  budget.n += 1;
  if (depth > MAX_DEPTH || budget.n > MAX_NODES) throw new RangeError("too deep or too large");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("non-integer number");
    return value;
  }
  if (Array.isArray(value)) {
    const keys = Reflect.ownKeys(value);
    if (keys.length !== value.length + 1) throw new TypeError("sparse or decorated array");
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (d === undefined || !("value" in d)) throw new TypeError("accessor element");
      out.push(copyPlain(d.value, budget, depth + 1));
    }
    return out;
  }
  if (!isPlainObject(value)) throw new TypeError("non-plain value");
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") throw new TypeError("symbol key");
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d === undefined || !("value" in d) || d.enumerable !== true) throw new TypeError("accessor or hidden property");
    Object.defineProperty(out, key, { value: copyPlain(d.value, budget, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** `maxNodes` only narrows the bound (a test seam); commit always uses the full bound. */
export const plainCopy = (value: unknown, maxNodes = MAX_NODES): unknown => {
  if (Number.isNaN(maxNodes)) throw new RangeError("maxNodes must not be NaN");
  const budget = { n: MAX_NODES - Math.min(maxNodes, MAX_NODES) };
  return copyPlain(value, budget);
};

/** Strict plan validation over plain data: unknown keys, digest and ID all checked. */
export function planFromPlain(value: unknown): OperationPlan | undefined {
  try {
    const parsed = parseOperationPlan(encodeCanonicalCbor(value as CborValue));
    return parsed.ok ? parsed.plan : undefined;
  } catch {
    return undefined;
  }
}

function planPath(planId: string): string {
  decodeTypedId(planId, "operationPlan");
  return `${PLANS_DIR}/${planId}.json`;
}

function claimPath(planId: string): string {
  decodeTypedId(planId, "operationPlan");
  return `${CLAIMS_DIR}/${planId}.json`;
}

function isClaim(planId: string, planDigest: string) {
  return (v: unknown): v is ClaimRecord => {
    if (!isPlainObject(v)) return false;
    const keys = Object.keys(v);
    return keys.length === 4 && ["planId", "planDigest", "approvalId", "claimedAt"].every((k) => Object.hasOwn(v, k))
      && v["planId"] === planId && v["planDigest"] === planDigest
      && typeof v["approvalId"] === "string" && APPROVAL_ID.test(v["approvalId"])
      && typeof v["claimedAt"] === "string";
  };
}

type Parsed =
  | { readonly ok: true; readonly planId: string; readonly approvalToken: string }
  | { readonly ok: false; readonly reason: "PLANLESS_MUTATION" | "MALFORMED_REQUEST" };

/** The request is exactly `{ planId, approvalToken }`, own string keys only. */
function parseRequest(raw: unknown): Parsed {
  if (raw === undefined) return { ok: false, reason: "PLANLESS_MUTATION" };
  let copy: unknown;
  try {
    copy = plainCopy(raw);
  } catch {
    return { ok: false, reason: "MALFORMED_REQUEST" };
  }
  if (!isPlainObject(copy)) return { ok: false, reason: "PLANLESS_MUTATION" };
  const keys = Object.keys(copy);
  if (keys.some((k) => k !== "planId" && k !== "approvalToken")) return { ok: false, reason: "MALFORMED_REQUEST" };
  const planId = Object.hasOwn(copy, "planId") ? copy["planId"] : undefined;
  const approvalToken = Object.hasOwn(copy, "approvalToken") ? copy["approvalToken"] : undefined;
  if (planId === undefined || approvalToken === undefined) return { ok: false, reason: "PLANLESS_MUTATION" };
  if (typeof planId !== "string" || typeof approvalToken !== "string") return { ok: false, reason: "MALFORMED_REQUEST" };
  if (planId === "" || approvalToken === "") return { ok: false, reason: "PLANLESS_MUTATION" };
  return { ok: true, planId, approvalToken };
}

export function createOperationCommitEngine(options: OperationCommitEngineOptions): OperationCommitEngine {
  const { store, approvals, now } = options;
  const executors = new Map<OperationKind, OperationExecutor>();
  for (const kind of OPERATIONS) {
    const executor = Object.hasOwn(options.executors, kind) ? options.executors[kind] : undefined;
    if (executor !== undefined) executors.set(kind, executor);
  }

  async function loadPlan(planId: string): Promise<OperationPlan | "absent" | "unreadable"> {
    let rel: string;
    try {
      rel = planPath(planId);
    } catch {
      return "absent";
    }
    const holder: { plan?: OperationPlan } = {};
    const read = await store.read(rel, (v): v is unknown => {
      const plan = planFromPlain(v);
      if (plan?.planId !== planId) return false;
      holder.plan = plan;
      return true;
    }, { failClosedOnQuarantine: true });
    if (read.status === "absent") return "absent";
    if (read.status === "quarantined" || holder.plan === undefined) return "unreadable";
    return holder.plan;
  }

  async function submitPlan(raw: unknown): Promise<SubmitResult> {
    let plan: OperationPlan | undefined;
    try {
      plan = planFromPlain(plainCopy(raw));
    } catch {
      return { ok: false, reason: "MALFORMED_PLAN" };
    }
    if (plan === undefined) return { ok: false, reason: "MALFORMED_PLAN" };
    const existing = await loadPlan(plan.planId);
    if (existing === "unreadable") return { ok: false, reason: "PLAN_UNREADABLE" };
    if (existing !== "absent") return { ok: true, planId: plan.planId };
    try {
      await store.write(planPath(plan.planId), plan, { expectedGeneration: 0, failClosedOnQuarantine: true });
    } catch (error: unknown) {
      if (error instanceof RecordQuarantinedError) return { ok: false, reason: "PLAN_UNREADABLE" };
      if (!(error instanceof RecordGenerationConflictError)) throw error;
      // A rival stored a record first; it must be this exact plan.
      const again = await loadPlan(plan.planId);
      if (again === "absent" || again === "unreadable") return { ok: false, reason: "PLAN_UNREADABLE" };
      if (again.planDigest !== plan.planDigest) return { ok: false, reason: "PLAN_CONFLICT" };
    }
    return { ok: true, planId: plan.planId };
  }

  async function run(raw: unknown, alias: OperationKind | undefined): Promise<CommitResult> {
    const req = parseRequest(raw);
    if (!req.ok) return refuse(req.reason);
    const loaded = await loadPlan(req.planId);
    if (loaded === "absent") return refuse("PLAN_NOT_FOUND");
    if (loaded === "unreadable") return refuse("PLAN_UNREADABLE");
    const plan = loaded;
    if (alias !== undefined && plan.operation !== alias) return refuse("ALIAS_OPERATION_MISMATCH");
    const executor = executors.get(plan.operation);
    if (executor === undefined) return refuse("NO_EXECUTOR");

    const claimRel = claimPath(plan.planId);
    const claimed = await store.read(claimRel, isClaim(plan.planId, plan.planDigest), { failClosedOnQuarantine: true });
    if (claimed.status === "quarantined") return refuse("CLAIM_UNREADABLE");
    if (claimed.status === "absent") {
      // First commit of this plan: the token is validated and consumed exactly once.
      const approved = await approvals.approve(plan, req.approvalToken);
      if (!approved.ok) return refuse(approved.reason, approved.fields === undefined ? {} : { fields: approved.fields });
      const claim: ClaimRecord = {
        planId: plan.planId, planDigest: plan.planDigest, approvalId: approved.approvalId, claimedAt: now().toISOString(),
      };
      try {
        await store.write(claimRel, claim, { expectedGeneration: 0, failClosedOnQuarantine: true });
      } catch (error: unknown) {
        if (error instanceof RecordQuarantinedError) return refuse("CLAIM_UNREADABLE");
        // A rival claimed first; the plan is approved either way.
        if (!(error instanceof RecordGenerationConflictError)) throw error;
      }
    }
    const outcome = await executor.commit({ plan, idempotencyKey: `op/${plan.planId}` });
    if (outcome.status === "refused") return refuse("EXECUTOR_REFUSED", { executorReason: outcome.reason });
    return { status: "committed", planId: plan.planId, replayed: outcome.replayed, result: outcome.result };
  }

  return {
    submitPlan,
    commit: (request) => run(request, undefined),
    commitSpecialized(tool, request) {
      const kind = typeof tool === "string" ? SPECIALIZED_COMMANDS.get(tool) : undefined;
      return kind === undefined ? Promise.resolve(refuse("UNKNOWN_COMMAND")) : run(request, kind);
    },
    async reconcile() {
      const reports: { operation: string; report: unknown }[] = [];
      for (const [operation, executor] of executors) {
        if (executor.reconcile !== undefined) reports.push({ operation, report: await executor.reconcile() });
      }
      return reports;
    },
  };
}
