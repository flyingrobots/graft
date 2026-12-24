// G8.3 forget plans. Plans the deletion of one workspace's Graft-managed
// registry, cache and history records without mutating anything, then commits
// the reviewed plan through the G5.4 journal so the commit deletes precisely
// the reviewed set. See docs/design/SURFACE_g8-3-forget-plans.md.

import { storedGuard, CACHE_KINDS, artifactPath } from "../cache/incarnation-cache.js";
import {
  buildOperationPlan,
  type OperationPlan,
  type PlanRejection,
  type ResidualRecord,
} from "../contracts/operation-plan.js";
import { guardedCommit, type Observation } from "../contracts/operation-precondition-engine.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { isMaintenanceRegistration } from "./activation.js";
import { repoLocalBindingGuard } from "./repo-local-init.js";
import { isSessionRecord } from "./session-maintenance.js";
import { isAuthority, isReceipt, type AuditReceipt } from "./consent-authority.js";
import { isClaim, isHistoryBinding } from "./history-binding.js";
import { grantStanding } from "./durable-grant-record.js";
import { createMutationJournal, type ProbeOutcome, type RefusalReason } from "./mutation-journal.js";
import { plainCopy, planFromPlain, type ExecutorInput, type ExecutorOutcome, type OperationExecutor } from "./operation-commit.js";
import { manifestGuard } from "./provider-store.js";
import { createRecordRepositories, exclusionPostureLockPath, ExclusionRegistryQuarantinedError } from "./record-repositories.js";
import {
  RecordGenerationConflictError,
  RecordQuarantinedError,
  createRecordStore,
  recordDigest,
  type LockHold,
  type RecordReadResult,
  type RecordStore,
} from "./record-store.js";
import { inspectRegistryRecord, removeRegistryRecordIf } from "./workspace-registry.js";

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const KEY_PREFIX = "workspace-forget/";
const FENCE_RESOURCE = /^forget-fences\/([A-Za-z0-9_]+)\.json$/;
const ownsFence = (resource: string): boolean => resource.startsWith("forget-fences/");
const FREE_ID = /^[a-z][a-z0-9_]{2,127}$/;
const ARTIFACT_FILE = /^(art_[0-9a-f]{32})\.json$/;
/**
 * A quarantined copy whose metadata record is missing. Reading that record already reports it
 * unreadable by name, so the copy is not reported a second time.
 */
const reportedByRecord = (name: string, names: readonly string[]): boolean =>
  name.startsWith("metadata.json.quarantine.") && !names.includes("metadata.json");
/** Lock files and their staging files hold only random tokens. */
const LOCK_FILE = /\.lock(\..+\.own)?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SELECT_KEYS = ["registry", "cache", "history"] as const;
const REQUEST_KEYS = ["workspaceId", "incarnationId", "select"] as const;
const PRECONDITION_KEYS = ["fenceGeneration", "exclusion", "generations", "digests", "fingerprints"] as const;
const SUBJECT_KEYS = ["targets", "generations", "digests", "fingerprints", "exclusion"] as const;
const MAX_ENTRIES = 100_000;

export type ForgetCategory = (typeof SELECT_KEYS)[number];
export type ExclusionPosture = "allowed" | "excluded";

export interface ForgetSelection {
  readonly registry: boolean;
  readonly cache: boolean;
  readonly history: boolean;
}

export interface ForgetHooks {
  /** Test seams. `beforeRemove` runs inside the per-target failure boundary; the others propagate. */
  readonly beforeFenceBump?: () => void | Promise<void>;
  readonly afterFenceBump?: () => void | Promise<void>;
  readonly beforeRemove?: (target: string) => void | Promise<void>;
  readonly afterRemove?: (target: string) => void | Promise<void>;
}

export interface WorkspaceForgetterOptions {
  readonly root: string;
  readonly now: () => Date;
  /** Host decision: may the caller forget this workspace (full workspace authority or `registry-admin`). */
  readonly authorize: (workspaceId: string) => boolean | Promise<boolean>;
  readonly ttlMs?: number;
  /** Audience the host's approval token must name; defaults to `graft-daemon`. */
  readonly approvalAudience?: string;
  /** Test seam: the store the journal writes through. */
  readonly journalStore?: RecordStore;
  /** Test seam: the store that targets, the fence and the posture lock are read, removed and locked through. */
  readonly store?: RecordStore;
  readonly hooks?: ForgetHooks;
  /** Test seam: narrows the commit parser's node bound that plans are checked against. */
  readonly maxPlanNodes?: number;
}

export type ForgetPlanRefusal =
  | "UNAUTHORIZED"
  | "MALFORMED_REQUEST"
  | "FENCE_UNREADABLE"
  | "EXCLUSION_UNREADABLE"
  /** The plan would exceed the commit parser's size bound, so it could never be committed. */
  | "PLAN_TOO_LARGE"
  | PlanRejection;
export type ForgetBlockedReason = "STATE_UNREADABLE" | "HISTORY_ACTIVE" | "PROVIDER_DATA_PRESENT"
  /** A durable grant could authorize maintenance again after the binding is recreated; revoke it first. */
  | "GRANT_NOT_REVOKED";

export type ForgetPlanOutcome =
  | { readonly status: "planned"; readonly plan: OperationPlan; readonly exclusion: ExclusionPosture }
  | { readonly status: "refused"; readonly reason: ForgetPlanRefusal }
  | { readonly status: "blocked"; readonly reason: ForgetBlockedReason; readonly targets: readonly string[] };

export type ForgetCommitRefusal = RefusalReason | "UNAUTHORIZED" | "PLAN_NOT_FORGET" | "FENCE_UNREADABLE" | "EXCLUSION_UNREADABLE";

export type ForgetCommitOutcome =
  | {
    readonly status: "committed" | "partial";
    readonly replayed: boolean;
    readonly deleted: readonly string[];
    readonly failed: readonly string[];
  }
  /** The operation ran and may have deleted records, but the caller lost authority to see its result. */
  | { readonly status: "undisclosed"; readonly reason: "AUTHORITY_LAPSED" }
  | { readonly status: "refused"; readonly reason: ForgetCommitRefusal; readonly changed?: readonly string[]; readonly detail?: string };

export interface ForgetReconcileReport {
  readonly committed: readonly string[];
  readonly aborted: readonly string[];
  readonly quarantined: readonly string[];
  readonly corrupt: readonly string[];
  /** Operations whose posture lock was busy, for example with their own live commit. */
  readonly pending?: readonly string[];
}

export interface WorkspaceForgetter {
  /** Read-only: no record is created, moved aside or removed. */
  plan(request: unknown): Promise<ForgetPlanOutcome>;
  commit(input: { plan: unknown; idempotencyKey: string }): Promise<ForgetCommitOutcome>;
  /** The G5.7 executor for `forget`. */
  readonly executor: OperationExecutor;
  reconcile(): Promise<ForgetReconcileReport>;
}

interface Subject {
  readonly targets: readonly string[];
  readonly generations: Readonly<Record<string, number>>;
  /** Content digest per record target: generations restart at 1, so they alone are not identity. */
  readonly digests: Readonly<Record<string, string>>;
  readonly fingerprints: Readonly<Record<string, string>>;
  /** The reviewed exclusion posture, rechecked after the fence write and on recovery. */
  readonly exclusion: ExclusionPosture;
}
interface ForgetResult {
  readonly deleted: readonly string[];
  readonly failed: readonly string[];
}
type Spec =
  | { readonly mode: "record"; readonly rank: number; readonly category: ForgetCategory; readonly rel: string; readonly guard: (v: unknown) => boolean }
  | { readonly mode: "raw"; readonly rank: number; readonly category: "registry"; readonly incarnationId: string | undefined };
type Observed =
  | { readonly status: "absent" }
  | { readonly status: "unreadable" }
  | { readonly status: "record"; readonly generation: number; readonly digest: string; readonly data: Record<string, unknown> }
  | { readonly status: "raw"; readonly sha256: string };

class FenceUnreadableError extends Error {}
class ExclusionUnreadableError extends Error {}
class StalePlanSignal extends Error {}
class UnauthorizedSignal extends Error {}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const hasExactKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
};
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
const byCodeUnit = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

function typed(value: unknown, kind: IdKind): value is string {
  if (typeof value !== "string") return false;
  try {
    decodeTypedId(value, kind);
    return true;
  } catch {
    return false;
  }
}

/** Copies caller data once into a null-prototype object, so an own `__proto__` key stays an ordinary key. */
function copyFields(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlain(raw)) return undefined;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string") return undefined;
    const d = Object.getOwnPropertyDescriptor(raw, key);
    if (d === undefined || !("value" in d) || d.enumerable !== true) return undefined;
    Object.defineProperty(out, key, { value: d.value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

interface Request {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly select: ForgetSelection;
}

function parseRequest(raw: unknown): Request | undefined {
  const top = copyFields(raw);
  if (top === undefined || !hasExactKeys(top, REQUEST_KEYS)) return undefined;
  const sel = copyFields(top["select"]);
  if (sel === undefined || !hasExactKeys(sel, SELECT_KEYS)) return undefined;
  const { workspaceId, incarnationId } = top;
  if (!typed(workspaceId, "workspace") || !typed(incarnationId, "incarnation")) return undefined;
  const flags = SELECT_KEYS.map((k) => sel[k]);
  if (!flags.every((f): f is boolean => typeof f === "boolean")) return undefined;
  return { workspaceId, incarnationId, select: { registry: flags[0] ?? false, cache: flags[1] ?? false, history: flags[2] ?? false } };
}

const identityGuard = (fields: Readonly<Record<string, string>>) => (v: unknown): boolean =>
  isPlain(v) && Object.entries(fields).every(([k, id]) => Object.hasOwn(v, k) && v[k] === id);

/** The owning service's model check plus the identity its path names, so forget never plans a record that service rejects. */
const modelGuard = (model: (v: unknown) => boolean, fields: Readonly<Record<string, string>>) => (v: unknown): boolean =>
  model(v) && identityGuard(fields)(v);

function seg(parts: readonly string[], i: number): string {
  const v = parts[i];
  if (v === undefined) throw new RangeError("Malformed forget target");
  return v;
}

/** Resolves a target name to how it is stored and guarded; throws on any malformed name. */
function specFor(ws: string, name: string): Spec {
  const parts = name.split("/");
  const base = `workspaces/${ws}`;
  const need = (kind: IdKind, i: number): string => {
    const id = seg(parts, i);
    if (!typed(id, kind)) throw new RangeError("Malformed forget target");
    return id;
  };
  const free = (i: number): string => {
    const id = seg(parts, i);
    if (!FREE_ID.test(id)) throw new RangeError("Malformed forget target");
    return id;
  };
  const arity = (n: number): void => {
    if (parts.length !== n) throw new RangeError("Malformed forget target");
  };
  switch (seg(parts, 0)) {
    case "registry": {
      const kind = seg(parts, 1);
      if (kind === "workspace") { arity(2); return { mode: "raw", rank: 8, category: "registry", incarnationId: undefined }; }
      if (kind === "incarnation") { arity(3); return { mode: "raw", rank: 7, category: "registry", incarnationId: need("incarnation", 2) }; }
      if (kind === "view") {
        arity(3);
        const id = need("view", 2);
        return { mode: "record", rank: 6, category: "registry", rel: `${base}/views/${id}.json`, guard: identityGuard({ workspaceId: ws, viewId: id }) };
      }
      if (kind === "observation") {
        arity(3);
        const id = free(2);
        return { mode: "record", rank: 6, category: "registry", rel: `${base}/observations/${id}.json`, guard: identityGuard({ workspaceId: ws, observationId: id }) };
      }
      break;
    }
    case "cache": {
      arity(4);
      const inc = need("incarnation", 1);
      const kind = seg(parts, 2);
      const art = seg(parts, 3);
      if (!(CACHE_KINDS as readonly string[]).includes(kind) || !/^art_[0-9a-f]{32}$/.test(art)) break;
      const k = kind as (typeof CACHE_KINDS)[number];
      return { mode: "record", rank: 0, category: "cache", rel: artifactPath(ws, inc, k, art), guard: storedGuard(ws, inc, art) };
    }
    case "history": {
      if (seg(parts, 1) === "consent") {
        arity(3);
        const id = need("consentAuthority", 2);
        return { mode: "record", rank: 4, category: "history", rel: `${base}/consent-authority/${id}.json`, guard: modelGuard(isAuthority, { workspaceId: ws, consentAuthorityRecordId: id }) };
      }
      const hb = need("historyBinding", 1);
      const what = seg(parts, 2);
      if (what === "binding") {
        arity(3);
        return { mode: "record", rank: 1, category: "history", rel: `${base}/history-bindings/${hb}.json`, guard: modelGuard(isHistoryBinding, { workspaceId: ws, historyBindingId: hb }) };
      }
      if (what === "maintenance") {
        arity(3);
        return { mode: "record", rank: 2, category: "history", rel: `${base}/maintenance/${hb}.json`, guard: modelGuard(isMaintenanceRegistration, { workspaceId: ws, historyBindingId: hb }) };
      }
      if (what === "session") {
        arity(3);
        return { mode: "record", rank: 2, category: "history", rel: `${base}/maintenance-sessions/${hb}.json`, guard: modelGuard(isSessionRecord, { workspaceId: ws, historyBindingId: hb }) };
      }
      if (what === "repo-local-binding") {
        arity(3);
        return { mode: "record", rank: 1, category: "history", rel: `${base}/history/${hb}/binding.json`, guard: repoLocalBindingGuard({ workspaceId: ws, historyBindingId: hb }) };
      }
      if (what === "manifest") {
        arity(3);
        return { mode: "record", rank: 3, category: "history", rel: `${base}/history/${hb}/store.json`, guard: manifestGuard({ workspaceId: ws, historyBindingId: hb }) };
      }
      if (what === "claim") {
        arity(4);
        const hs = need("historyStore", 3);
        return { mode: "record", rank: 5, category: "history", rel: `history-stores/${hs}.json`, guard: modelGuard(isClaim, { historyStoreId: hs, historyBindingId: hb, workspaceId: ws }) };
      }
      break;
    }
    default:
  }
  throw new RangeError("Malformed forget target");
}

/** What a workspace directory may hold, and the category whose state it is. */
const WORKSPACE_ENTRIES: ReadonlyMap<string, readonly ForgetCategory[]> = new Map([
  ["metadata.json", ["registry"]],
  ["incarnations", ["registry", "cache"]],
  ["views", ["registry"]],
  ["observations", ["registry"]],
  ["consent-authority", ["history"]],
  ["history-bindings", ["history"]],
  ["maintenance", ["history"]],
  ["maintenance-sessions", ["history"]],
  ["maintenance-grants", ["history"]],
  ["maintenance-grant-locks", ["history"]],
  ["history", ["history"]],
]);

const orderTargets = (ws: string, names: readonly string[]): string[] =>
  [...names].sort((a, b) => specFor(ws, a).rank - specFor(ws, b).rank || byCodeUnit(a, b));

const isDigestMap = (v: unknown): boolean =>
  isPlain(v) && Object.values(v).every((f) => typeof f === "string" && SHA256_HEX.test(f));

function isSubject(value: unknown): value is Subject {
  if (!isPlain(value) || !hasExactKeys(value, SUBJECT_KEYS)) return false;
  const { targets, generations, digests, fingerprints, exclusion } = value;
  return isStringArray(targets) && isPlain(generations) && isDigestMap(digests) && isDigestMap(fingerprints)
    && Object.values(generations).every((g) => Number.isSafeInteger(g))
    && (exclusion === "allowed" || exclusion === "excluded");
}

function isForgetResult(value: unknown): value is ForgetResult {
  return isPlain(value) && hasExactKeys(value, ["deleted", "failed"]) && isStringArray(value["deleted"]) && isStringArray(value["failed"]);
}

const fencePath = (ws: string): string => {
  decodeTypedId(ws, "workspace");
  return `forget-fences/${ws}.json`;
};

function fenceGuard(workspaceId: string) {
  return (v: unknown): v is { workspaceId: string; lastOperationId: string } =>
    isPlain(v) && hasExactKeys(v, ["workspaceId", "lastOperationId"]) && v["workspaceId"] === workspaceId && typeof v["lastOperationId"] === "string";
}

const FIXED_RESIDUALS: readonly ResidualRecord[] = [
  { kind: "operation-plan", retentionDays: 0, containsAbsolutePaths: false },
  { kind: "operation-journal", retentionDays: 0, containsAbsolutePaths: false },
  { kind: "commit-claim", retentionDays: 0, containsAbsolutePaths: false },
  { kind: "forget-fence", retentionDays: 0, containsAbsolutePaths: false },
];

export function createWorkspaceForgetter(options: WorkspaceForgetterOptions): WorkspaceForgetter {
  const { root, now, hooks } = options;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const approvalAudience = options.approvalAudience ?? "graft-daemon";
  const store = options.store ?? createRecordStore({ root });
  const repos = createRecordRepositories(store);

  const authorized = async (ws: string): Promise<boolean> => {
    const verdict: unknown = await options.authorize(ws);
    return verdict === true;
  };

  async function readFence(ws: string): Promise<{ generation: number; lastOperationId: string | undefined }> {
    const read = await store.read(fencePath(ws), fenceGuard(ws), { failClosedOnQuarantine: true, quarantine: false });
    if (read.status === "quarantined") throw new FenceUnreadableError(read.reason);
    if (read.status === "absent") return { generation: 0, lastOperationId: undefined };
    return { generation: read.generation, lastOperationId: read.data.lastOperationId };
  }

  async function exclusionOf(ws: string): Promise<ExclusionPosture> {
    try {
      const read = await repos.exclusions.get({ quarantine: false });
      if (read.status === "quarantined") throw new ExclusionUnreadableError(read.reason);
      return read.status === "ok" && read.data.excludedWorkspaceIds.includes(ws) ? "excluded" : "allowed";
    } catch (error: unknown) {
      if (error instanceof ExclusionRegistryQuarantinedError) throw new ExclusionUnreadableError(error.reason);
      throw error;
    }
  }

  /** Read-only. A record that cannot be inspected (unsafe mode, owner, I/O) is `unreadable`, never thrown. */
  async function observeName(ws: string, name: string): Promise<Observed> {
    const spec = specFor(ws, name);
    try {
      if (spec.mode === "raw") {
        const seen = await inspectRegistryRecord(root, { workspaceId: ws, incarnationId: spec.incarnationId });
        if (seen.status === "absent") return { status: "absent" };
        return seen.status === "ok" ? { status: "raw", sha256: seen.sha256 } : { status: "unreadable" };
      }
      const guard = (v: unknown): v is Record<string, unknown> => spec.guard(v);
      const read = await store.read(spec.rel, guard, { failClosedOnQuarantine: true, quarantine: false });
      if (read.status === "absent") return { status: "absent" };
      if (read.status === "quarantined") return { status: "unreadable" };
      return { status: "record", generation: read.generation, digest: recordDigest(read.data), data: read.data };
    } catch (error: unknown) {
      if (error instanceof Error) return { status: "unreadable" };
      throw error;
    }
  }

  /**
   * Whether every grant of the workspace is still revoked. Call under the posture lock, which an
   * install also takes; a grant that cannot be read or listed counts as not revoked.
   */
  async function grantsRevoked(ws: string, subject: Subject): Promise<boolean> {
    if (!subject.targets.some((t) => t.startsWith("history/"))) return true;
    try {
      for (const n of await store.listNames(`workspaces/${ws}/maintenance-grants`)) {
        const hb = n.split(".")[0];
        if (!typed(hb, "historyBinding")) continue;
        const standing = await grantStanding(store, { workspaceId: ws, historyBindingId: hb });
        if (standing !== "revoked" && standing !== "none") return false;
      }
      return true;
    } catch (error: unknown) {
      if (error instanceof Error) return false;
      throw error;
    }
  }

  /** Every binding ID with a record or a quarantined copy, read now; throws when it cannot be listed. */
  async function currentBindings(ws: string): Promise<string[]> {
    const names = await store.listNames(`workspaces/${ws}/history-bindings`);
    return [...new Set(names.filter((n) => !LOCK_FILE.test(n)).map((n) => n.split(".")[0]))].filter((id) => typed(id, "historyBinding"));
  }

  /**
   * Whether a binding that exists now depends on a history target: its own registration, session,
   * manifest or claim, or the consent it cites. Bindings go first, so one that is still here could
   * not be removed or was activated since review, and an unreadable one counts as dependent.
   * Records an activation reuses look unchanged, so their digests cannot show this.
   */
  async function neededByBinding(ws: string, name: string): Promise<boolean> {
    const parts = name.split("/");
    if (parts[0] !== "history" || parts[2] === "binding") return false;
    if (parts[1] !== "consent") return (await observeName(ws, `history/${seg(parts, 1)}/binding`)).status !== "absent";
    for (const hb of await currentBindings(ws)) {
      const seen = await observeName(ws, `history/${hb}/binding`);
      if (seen.status === "unreadable" || (seen.status === "record" && seen.data["consentAuthorityRecordId"] === parts[2])) return true;
    }
    return false;
  }

  /**
   * Removes one target at its reviewed state. A target that is already gone is an error on a
   * fresh commit, which did not delete it; recovery accepts it, because the crashed run may have.
   */
  async function removeExact(ws: string, name: string, subject: Subject, run: "commit" | "recovery"): Promise<void> {
    const spec = specFor(ws, name);
    if (spec.mode === "raw") {
      const sha = subject.fingerprints[name];
      if (sha === undefined) throw new RangeError("No reviewed fingerprint for target");
      const done = await removeRegistryRecordIf(root, { workspaceId: ws, incarnationId: spec.incarnationId }, sha);
      if (done === "changed") throw new Error("registry record changed since review");
      if (done === "absent" && run === "commit") throw new Error("registry record vanished since review");
      return;
    }
    const generation = subject.generations[name];
    const digest = subject.digests[name];
    if (generation === undefined || digest === undefined) throw new RangeError("No reviewed generation for target");
    // The digest is checked under the record lock: a record recreated at the same
    // generation with other data is refused, never deleted.
    const remove = () => store.remove(spec.rel, { expectedGeneration: generation, expectedDigest: digest });
    const parts = name.split("/");
    const removeUnneeded = async (): Promise<unknown> => {
      if (await neededByBinding(ws, name)) throw new Error("a binding still depends on this record");
      return remove();
    };
    try {
      if (parts[0] === "history" && parts[2] === "claim") await repos.withHistoryStoreLock({ historyStoreId: seg(parts, 3) }, removeUnneeded);
      else await removeUnneeded();
    } catch (error: unknown) {
      if (run === "commit" || !(error instanceof RecordGenerationConflictError)) throw error;
      const peek = await store.read(spec.rel, (v): v is unknown => v !== undefined, { failClosedOnQuarantine: true, quarantine: false });
      if (peek.status !== "absent") throw error;
    }
  }

  /**
   * Removes the reviewed set in dependency order. A binding goes first and what it depends on
   * only once it is gone, so a binding that survives keeps its store, consent and registration.
   * What is left behind still names this workspace, so a fresh plan finds it.
   *
   * The posture lock can expire during a long deletion. It is confirmed and renewed before
   * each removal, and the posture is read again before a binding or claim goes. Once either
   * fails nothing more is removed, and every remaining target is reported failed.
   */
  async function removeReviewed(ws: string, subject: Subject, run: "commit" | "recovery", hold: LockHold): Promise<ForgetResult> {
    const withHooks = run === "commit";
    const deleted: string[] = [];
    const failed: string[] = [];
    let stopped = false;
    const mayRemove = async (target: string): Promise<boolean> => {
      try {
        if (!(await hold.renew())) return false;
        return !/\/(repo-local-)?binding$|\/claim\//.test(target) || (await exclusionOf(ws)) === subject.exclusion;
      } catch {
        return false;
      }
    };
    for (const target of orderTargets(ws, subject.targets)) {
      if (stopped) {
        failed.push(target);
        continue;
      }
      try {
        if (withHooks) await hooks?.beforeRemove?.(target);
        if (!(await mayRemove(target))) {
          stopped = true;
          throw new Error("the exclusion posture is no longer held");
        }
        await removeExact(ws, target, subject, run);
        deleted.push(target);
      } catch {
        failed.push(target);
      }
      if (withHooks) await hooks?.afterRemove?.(target);
    }
    return { deleted, failed };
  }

  const journal = createMutationJournal({
    store: options.journalStore ?? store,
    fenceReader: async (resource) => {
      const m = FENCE_RESOURCE.exec(resource);
      const ws = m?.[1];
      if (ws === undefined) throw new FenceUnreadableError("unrecognized fence resource");
      return (await readFence(ws)).generation;
    },
    now,
  });

  /** Read-only: the fields of a store claim, or undefined when it cannot be read. */
  async function readClaim(hs: string): Promise<Record<string, unknown> | undefined> {
    try {
      const read = await store.read(`history-stores/${hs}.json`, isPlain, { quarantine: false });
      return read.status === "ok" ? read.data : undefined;
    } catch (error: unknown) {
      if (error instanceof Error) return undefined;
      throw error;
    }
  }

  interface Discovery {
    readonly names: Record<ForgetCategory, string[]>;
    readonly unreadable: Record<ForgetCategory, string[]>;
    readonly generations: Record<string, number>;
    readonly digests: Record<string, string>;
    readonly fingerprints: Record<string, string>;
    readonly activeBindings: string[];
    readonly providerData: string[];
    /** Grant records are never targets: a revoked one keeps the epoch an older grant must not pass. */
    readonly grants: string[];
    readonly unrevokedGrants: string[];
    readonly unrecognized: string[];
    cachePruneFence: boolean;
    epochFloor: boolean;
    /** A store claim whose owner cannot be read: it may or may not belong to this workspace. */
    unownedClaim: boolean;
  }

  async function discover(ws: string): Promise<Discovery> {
    const found: Discovery = {
      names: { registry: [], cache: [], history: [] },
      unreadable: { registry: [], cache: [], history: [] },
      generations: {}, digests: {}, fingerprints: {}, activeBindings: [], providerData: [], grants: [], unrevokedGrants: [], unrecognized: [],
      cachePruneFence: false, epochFloor: false, unownedClaim: false,
    };
    const base = `workspaces/${ws}`;
    let budget = 0;
    const take = (): void => {
      budget += 1;
      if (budget > MAX_ENTRIES) throw new RangeError("workspace holds too many records to forget in one plan");
    };
    const unreadable = (category: ForgetCategory, name: string): void => {
      if (!found.unreadable[category].includes(name)) found.unreadable[category].push(name);
    };
    /** Lists a directory; a listing that fails marks each owning category unlisted instead of aborting. */
    const list = async (dir: string, categories: readonly ForgetCategory[]): Promise<readonly string[]> => {
      try {
        return await store.listNames(dir);
      } catch (error: unknown) {
        if (!(error instanceof Error)) throw error;
        for (const c of categories) unreadable(c, `${c}/unlisted`);
        return [];
      }
    };
    const consider = async (name: string): Promise<Observed> => {
      take();
      const spec = specFor(ws, name);
      const seen = await observeName(ws, name);
      if (seen.status === "unreadable") unreadable(spec.category, name);
      if (seen.status === "record" || seen.status === "raw") {
        found.names[spec.category].push(name);
        if (seen.status === "record") { found.generations[name] = seen.generation; found.digests[name] = seen.digest; }
        else found.fingerprints[name] = seen.sha256;
      }
      return seen;
    };
    /**
     * The recognised entries of a directory under the workspace. A quarantined copy is unreadable
     * state of its category; any other entry forget does not know is disclosed by its path.
     */
    const entries = async (dir: string, known: (name: string) => boolean, categories: readonly ForgetCategory[]): Promise<string[]> => {
      const out: string[] = [];
      const names = await list(`${base}${dir}`, categories);
      for (const n of names) {
        if (reportedByRecord(n, names)) continue;
        if (known(n)) out.push(n);
        else if (n.includes(".quarantine.")) for (const c of categories) unreadable(c, `${c}/quarantined`);
        else if (!LOCK_FILE.test(n)) {
          take();
          found.unrecognized.push(`unrecognized${dir}/${n}`);
        }
      }
      return out.sort(byCodeUnit);
    };
    const jsonIds = async (dir: string, valid: (id: string) => boolean, category: ForgetCategory): Promise<string[]> =>
      (await entries(dir, (n) => n.endsWith(".json") && valid(n.slice(0, -5)), [category])).map((n) => n.slice(0, -5));

    const top = await list(base, SELECT_KEYS);
    for (const n of top) {
      const known = WORKSPACE_ENTRIES.get(n);
      if (reportedByRecord(n, top) || known !== undefined || LOCK_FILE.test(n)) continue;
      const at = n.indexOf(".quarantine.");
      const owners = at < 0 ? undefined : WORKSPACE_ENTRIES.get(n.slice(0, at));
      if (owners === undefined) {
        take();
        found.unrecognized.push(`unrecognized/${n}`);
      } else for (const c of owners) unreadable(c, `${c}/quarantined`);
    }
    await consider("registry/workspace");
    for (const inc of await entries("/incarnations", (n) => typed(n, "incarnation"), ["registry"])) {
      const dir = `/incarnations/${inc}`;
      await entries(dir, (n) => n === "metadata.json" || n === "cache", ["registry"]);
      await consider(`registry/incarnation/${inc}`);
      const kinds: readonly string[] = CACHE_KINDS;
      const cache = await entries(`${dir}/cache`, (n) => kinds.includes(n) || n === "prune-fence.json" || n === "epoch-floors", ["cache"]);
      if (cache.includes("prune-fence.json")) found.cachePruneFence = true;
      if ((await entries(`${dir}/cache/epoch-floors`, (n) => n.endsWith(".json") && typed(n.slice(0, -5), "view"), ["cache"])).length > 0) found.epochFloor = true;
      for (const kind of CACHE_KINDS) {
        for (const n of await entries(`${dir}/cache/${kind}`, (f) => ARTIFACT_FILE.test(f), ["cache"])) {
          await consider(`cache/${inc}/${kind}/${n.slice(0, -5)}`);
        }
      }
    }
    for (const id of await jsonIds("/views", (i) => typed(i, "view"), "registry")) await consider(`registry/view/${id}`);
    for (const id of await jsonIds("/observations", (i) => FREE_ID.test(i), "registry")) await consider(`registry/observation/${id}`);

    for (const id of await jsonIds("/consent-authority", (i) => typed(i, "consentAuthority"), "history")) {
      await consider(`history/consent/${id}`);
    }
    const claimed = new Set<string>();
    const bindingIds = await jsonIds("/history-bindings", (i) => typed(i, "historyBinding"), "history");
    for (const hb of bindingIds) {
      const seen = await consider(`history/${hb}/binding`);
      if (seen.status === "record") {
        if (seen.data["lifecycle"] === "active") found.activeBindings.push(`history/${hb}/binding`);
        const hs = String(seen.data["historyStoreId"]);
        claimed.add(hs);
        await consider(`history/${hb}/claim/${hs}`);
      }
    }
    // Activation writes the claim before its binding, so an interrupted one leaves a claim no
    // binding names. The claim directory is shared by every workspace: only claims that name
    // this workspace become targets, and nothing about another workspace's claim is returned.
    // Records sort before their quarantined copies, so a copy of our own claim is recognised.
    for (const n of [...(await list("history-stores", ["history"]))].sort(byCodeUnit)) {
      const m = /^([^.]+)\.json(\.quarantine\..+)?$/.exec(n);
      const hs = m?.[1];
      if (hs === undefined || !typed(hs, "historyStore")) continue;
      if (claimed.has(hs)) {
        if (m?.[2] !== undefined) unreadable("history", "history/quarantined");
        continue;
      }
      const data = m?.[2] === undefined ? await readClaim(hs) : undefined;
      if (data?.["workspaceId"] === ws) {
        claimed.add(hs);
        const hb = data["historyBindingId"];
        if (typed(hb, "historyBinding")) await consider(`history/${hb}/claim/${hs}`);
        else unreadable("history", `history/claim-malformed/${hs}`);
      } else if (data === undefined || !typed(data["workspaceId"], "workspace")) {
        found.unownedClaim = true;
      }
    }
    for (const hb of await jsonIds("/maintenance", (i) => typed(i, "historyBinding"), "history")) {
      await consider(`history/${hb}/maintenance`);
    }
    for (const hb of await jsonIds("/maintenance-sessions", (i) => typed(i, "historyBinding"), "history")) {
      await consider(`history/${hb}/session`);
    }
    for (const hb of await jsonIds("/maintenance-grants", (i) => typed(i, "historyBinding"), "history")) {
      take();
      const name = `history/${hb}/grant`;
      const standing = await grantStanding(store, { workspaceId: ws, historyBindingId: hb });
      if (standing === "unreadable") unreadable("history", name);
      else if (standing !== "none") found.grants.push(name);
      if (standing === "not-revoked") found.unrevokedGrants.push(name);
    }
    await entries("/maintenance-grant-locks", () => false, ["history"]);
    for (const n of await entries("/history", (i) => typed(i, "historyBinding"), ["history"])) {
      await entries(`/history/${n}`, (f) => f === "store.json" || f === "binding.json" || f === "provider", ["history"]);
      await consider(`history/${n}/manifest`);
      await consider(`history/${n}/repo-local-binding`);
      if ((await list(`${base}/history/${n}/provider`, ["history"])).length > 0) found.providerData.push(`history/${n}/manifest`);
    }
    for (const c of SELECT_KEYS) found.names[c].sort(byCodeUnit);
    return found;
  }

  async function receiptResiduals(ws: string): Promise<ResidualRecord[]> {
    const out: ResidualRecord[] = [];
    let names: readonly string[];
    try {
      names = await store.listNames("consent");
    } catch (error: unknown) {
      if (!(error instanceof Error)) throw error;
      return [{ kind: "consent-audit-unreadable", retentionDays: 0, containsAbsolutePaths: true }];
    }
    for (const name of names) {
      const m = /^([a-z][a-z0-9_]{2,127})\.json(\.quarantine\..+)?$/.exec(name);
      const id = m?.[1];
      if (id === undefined) continue;
      const unreadableReceipt: ResidualRecord = { kind: "consent-audit-unreadable", retentionDays: 0, containsAbsolutePaths: true };
      if (m?.[2] !== undefined) { out.push(unreadableReceipt); continue; }
      const guard = (v: unknown): v is AuditReceipt => isReceipt(v) && v.receiptId === id;
      let read: RecordReadResult<AuditReceipt>;
      try {
        read = await store.read(`consent/${id}.json`, guard, { failClosedOnQuarantine: true, quarantine: false });
      } catch (error: unknown) {
        // An unsafe mode or owner is refused by throwing; it is disclosed like any unreadable receipt.
        if (!(error instanceof Error)) throw error;
        out.push(unreadableReceipt);
        continue;
      }
      if (read.status === "quarantined") out.push(unreadableReceipt);
      else if (read.status === "ok" && read.data.workspaceId === ws) {
        out.push({ kind: "consent-audit", retentionDays: read.data.retentionDays, containsAbsolutePaths: read.data.containsAbsolutePaths });
      }
    }
    return out;
  }

  async function buildPlan(req: Request): Promise<ForgetPlanOutcome> {
    const { workspaceId: ws, incarnationId, select } = req;
    let fenceGeneration: number;
    let exclusion: ExclusionPosture;
    try {
      fenceGeneration = (await readFence(ws)).generation;
      exclusion = await exclusionOf(ws);
    } catch (error: unknown) {
      if (error instanceof FenceUnreadableError) return { status: "refused", reason: "FENCE_UNREADABLE" };
      if (error instanceof ExclusionUnreadableError) return { status: "refused", reason: "EXCLUSION_UNREADABLE" };
      throw error;
    }
    const found = await discover(ws);
    const chosen = SELECT_KEYS.filter((c) => select[c]);
    const unreadable = chosen.flatMap((c) => found.unreadable[c]);
    if (unreadable.length > 0) return { status: "blocked", reason: "STATE_UNREADABLE", targets: [...unreadable].sort(byCodeUnit) };
    if (select.history) {
      if (found.unrevokedGrants.length > 0) return { status: "blocked", reason: "GRANT_NOT_REVOKED", targets: found.unrevokedGrants };
      if (exclusion === "allowed" && found.activeBindings.length > 0) {
        return { status: "blocked", reason: "HISTORY_ACTIVE", targets: [...found.activeBindings].sort(byCodeUnit) };
      }
      if (found.providerData.length > 0) {
        return { status: "blocked", reason: "PROVIDER_DATA_PRESENT", targets: [...found.providerData].sort(byCodeUnit) };
      }
    }
    const targets = chosen.flatMap((c) => found.names[c]);
    // Unselected state stays; what could not be read is disclosed as retained too.
    const retained = SELECT_KEYS.filter((c) => !select[c]).flatMap((c) => [...found.names[c], ...[...found.unreadable[c]].sort(byCodeUnit)]);
    // Grants and records forget does not know are never deleted, whatever was selected.
    retained.push(...found.grants, ...found.unrecognized);
    const generations: Record<string, number> = {};
    const digests: Record<string, string> = {};
    const fingerprints: Record<string, string> = {};
    for (const t of targets) {
      const g = found.generations[t];
      const d = found.digests[t];
      const f = found.fingerprints[t];
      if (g !== undefined) generations[t] = g;
      if (d !== undefined) digests[t] = d;
      if (f !== undefined) fingerprints[t] = f;
    }
    const residuals: ResidualRecord[] = [...FIXED_RESIDUALS, ...(await receiptResiduals(ws))];
    if (select.cache && found.cachePruneFence) residuals.push({ kind: "cache-prune-fence", retentionDays: 0, containsAbsolutePaths: false });
    if (select.cache && found.epochFloor) residuals.push({ kind: "cache-epoch-floor", retentionDays: 0, containsAbsolutePaths: false });
    if (exclusion === "excluded") residuals.push({ kind: "exclusion-entry", retentionDays: 0, containsAbsolutePaths: false });
    if (found.grants.length > 0) residuals.push({ kind: "maintenance-grant", retentionDays: 0, containsAbsolutePaths: false });
    if (found.unrecognized.length > 0) residuals.push({ kind: "unrecognized-record", retentionDays: 0, containsAbsolutePaths: true });
    if (select.history && found.unownedClaim) residuals.push({ kind: "history-claim-unreadable", retentionDays: 0, containsAbsolutePaths: false });
    const created = now();
    const built = buildOperationPlan({
      operation: "forget",
      workspaceId: ws,
      incarnationId,
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + ttlMs).toISOString(),
      preconditions: { fenceGeneration, exclusion, generations, digests, fingerprints },
      effects: { targets, writeTargets: targets, targetRepoMutation: false, retainedArtifacts: retained },
      residualRecords: residuals,
      approval: { scope: "workspace_forget", audience: approvalAudience },
    });
    if (!built.ok) return { status: "refused", reason: built.reason };
    // The commit side reads the plan through `plainCopy`; a plan past its bound could never commit.
    try {
      plainCopy(built.plan, options.maxPlanNodes);
    } catch (error: unknown) {
      if (error instanceof RangeError) return { status: "refused", reason: "PLAN_TOO_LARGE" };
      throw error;
    }
    return { status: "planned", plan: built.plan, exclusion };
  }

  interface Shape {
    readonly workspaceId: string;
    readonly subject: Subject;
    readonly fenceGeneration: number;
    readonly planned: OperationPlan;
  }

  /** Validates the reviewed plan once and returns only fresh values derived from it. */
  function planShape(raw: unknown): Shape | undefined {
    let plan: OperationPlan | undefined;
    try {
      plan = planFromPlain(plainCopy(raw));
    } catch {
      return undefined;
    }
    if (plan?.operation !== "forget" || plan.effects.targetRepoMutation) return undefined;
    if (!typed(plan.workspaceId, "workspace") || !typed(plan.incarnationId, "incarnation")) return undefined;
    const { targets, writeTargets } = plan.effects;
    if (targets.length === 0 || writeTargets.length !== targets.length || !writeTargets.every((t, i) => t === targets[i])) return undefined;
    const pre = plan.preconditions;
    if (!hasExactKeys(pre, PRECONDITION_KEYS)) return undefined;
    const fence = pre["fenceGeneration"];
    const exclusion = pre["exclusion"];
    const gens = pre["generations"];
    const sums = pre["digests"];
    const prints = pre["fingerprints"];
    if (typeof fence !== "number" || !Number.isSafeInteger(fence) || (exclusion !== "allowed" && exclusion !== "excluded")) return undefined;
    if (!isPlain(gens) || !isPlain(sums) || !isPlain(prints)) return undefined;
    const generations: Record<string, number> = {};
    const digests: Record<string, string> = {};
    const fingerprints: Record<string, string> = {};
    try {
      for (const t of targets) {
        const spec = specFor(plan.workspaceId, t);
        if (spec.mode === "raw") {
          const f = Object.hasOwn(prints, t) ? prints[t] : undefined;
          if (typeof f !== "string" || !SHA256_HEX.test(f)) return undefined;
          fingerprints[t] = f;
        } else {
          const g = Object.hasOwn(gens, t) ? gens[t] : undefined;
          const d = Object.hasOwn(sums, t) ? sums[t] : undefined;
          if (typeof g !== "number" || !Number.isSafeInteger(g)) return undefined;
          if (typeof d !== "string" || !SHA256_HEX.test(d)) return undefined;
          generations[t] = g;
          digests[t] = d;
        }
      }
    } catch {
      return undefined;
    }
    if (Object.keys(gens).length !== Object.keys(generations).length || Object.keys(sums).length !== Object.keys(digests).length
      || Object.keys(prints).length !== Object.keys(fingerprints).length) return undefined;
    return {
      workspaceId: plan.workspaceId,
      subject: { targets: [...targets], generations, digests, fingerprints, exclusion },
      fenceGeneration: fence,
      planned: plan,
    };
  }

  async function observePlan(shape: Shape, hold: LockHold): Promise<Observation> {
    const ws = shape.workspaceId;
    let renewedAt = Date.now();
    const observed = new Map<string, Observed>();
    const present: string[] = [];
    const generations: Record<string, number> = {};
    const digests: Record<string, string> = {};
    const fingerprints: Record<string, string> = {};
    for (const t of shape.subject.targets) {
      // Keep the lock fresh through a long read; a lost lock is caught before the fence moves.
      if (Date.now() - renewedAt > 1000) {
        await hold.renew();
        renewedAt = Date.now();
      }
      observed.set(t, await observeName(ws, t));
    }
    // A binding the plan did not name was activated since review and may use any history target,
    // even an unchanged one, so none of them still stands as reviewed.
    const isHistory = (t: string): boolean => t.startsWith("history/");
    const activated = shape.subject.targets.some(isHistory)
      && (await currentBindings(ws)).some((hb) => !observed.has(`history/${hb}/binding`));
    for (const [t, seen] of observed) {
      if (activated && isHistory(t)) continue;
      if (seen.status === "record") { present.push(t); generations[t] = seen.generation; digests[t] = seen.digest; }
      else if (seen.status === "raw") { present.push(t); fingerprints[t] = seen.sha256; }
    }
    return {
      workspaceId: ws,
      incarnationId: shape.planned.incarnationId,
      targets: present,
      preconditions: {
        fenceGeneration: (await readFence(ws)).generation,
        exclusion: await exclusionOf(ws),
        generations,
        digests,
        fingerprints,
      },
    };
  }

  async function runCommit(shape: Shape, idempotencyKey: string): Promise<ForgetCommitOutcome> {
    const { workspaceId: ws, subject, planned } = shape;
    const fenceRel = fencePath(ws);
    let stale: readonly string[] | undefined;
    const authority = { lapsed: false };
    try {
      const executed = await journal.execute({
        idempotencyKey: `${KEY_PREFIX}${idempotencyKey}`,
        plan: planned,
        fence: { resource: fenceRel, generation: shape.fenceGeneration },
        subject,
        apply: async (ctx) => {
          // Hold the posture lock from the recheck through the last deletion: an include
          // or exclude for this workspace waits until the reviewed set is gone.
          const guarded = await store.withLock(exclusionPostureLockPath(ws), async (hold) => {
            const observed = await observePlan(shape, hold);
            // The clock is sampled after the reads, so a plan that expired during them is refused.
            return guardedCommit(planned, () => observed, async () => {
              await hooks?.beforeFenceBump?.();
              if (!(await authorized(ws))) {
                authority.lapsed = true;
                throw new UnauthorizedSignal("authority lapsed");
              }
              if (!(await grantsRevoked(ws, subject))) {
                stale = ["grant:not-revoked"];
                throw new StalePlanSignal("a maintenance grant is not revoked");
              }
              // Recovery may have aborted this operation before the lock was acquired.
              if (!(await ctx.stillPrepared())) throw new Error("operation was settled by recovery");
              if (!(await hold.renew())) {
                stale = ["lock:exclusion-posture"];
                throw new StalePlanSignal("exclusion posture lock lost");
              }
              await store.write(
                fenceRel,
                { workspaceId: ws, lastOperationId: ctx.operationId },
                { expectedGeneration: ctx.fence.generation, failClosedOnQuarantine: true },
              );
              await hooks?.afterFenceBump?.();
              // An include or exclude can land between the posture read and the fence write.
              // Recheck after the fence write: a change refuses before anything is deleted, and
              // the journal records the operation as aborted, so recovery does not roll it forward.
              if ((await exclusionOf(ws)) !== subject.exclusion) {
                stale = ["precondition:exclusion"];
                throw new StalePlanSignal("exclusion posture changed after review");
              }
              return removeReviewed(ws, subject, "commit", hold);
            }, now());
          });
          if (!guarded.ok) {
            stale = guarded.changed;
            throw new StalePlanSignal("stale plan");
          }
          return guarded.value;
        },
      });
      if (executed.status === "refused") {
        if (authority.lapsed) return { status: "refused", reason: "UNAUTHORIZED" };
        if (stale !== undefined) return { status: "refused", reason: "OPERATION_PLAN_STALE", changed: [...stale] };
        return {
          status: "refused",
          reason: executed.reason,
          ...(executed.detail === undefined ? {} : { detail: executed.detail }),
        };
      }
      if (!isForgetResult(executed.result)) return { status: "refused", reason: "OPERATION_QUARANTINED", detail: "stored result is malformed" };
      const deleted = [...executed.result.deleted];
      const failed = [...executed.result.failed];
      return { status: failed.length === 0 ? "committed" : "partial", replayed: executed.replayed, deleted, failed };
    } catch (error: unknown) {
      if (error instanceof FenceUnreadableError || error instanceof RecordQuarantinedError) return { status: "refused", reason: "FENCE_UNREADABLE" };
      if (error instanceof ExclusionUnreadableError) return { status: "refused", reason: "EXCLUSION_UNREADABLE" };
      throw error;
    }
  }

  const forgetter: WorkspaceForgetter = {
    async plan(request) {
      const req = parseRequest(request);
      if (req === undefined) return { status: "refused", reason: "MALFORMED_REQUEST" };
      if (!(await authorized(req.workspaceId))) return { status: "refused", reason: "UNAUTHORIZED" };
      const outcome = await buildPlan(req);
      // Authority can lapse while the store is read; nothing it revealed may be returned then.
      if (!(await authorized(req.workspaceId))) return { status: "refused", reason: "UNAUTHORIZED" };
      return outcome;
    },

    async commit(input) {
      const key: unknown = input.idempotencyKey;
      if (typeof key !== "string" || key === "") throw new TypeError("Idempotency key must be a non-empty string");
      const shape = planShape(input.plan);
      if (shape === undefined) return { status: "refused", reason: "PLAN_NOT_FORGET" };
      const ws = shape.workspaceId;
      if (!(await authorized(ws))) return { status: "refused", reason: "UNAUTHORIZED" };
      const outcome = await runCommit(shape, key);
      if (await authorized(ws)) return outcome;
      // Nothing store-derived may be returned now, but a run that deleted must not read as a refusal.
      return outcome.status === "refused" ? { status: "refused", reason: "UNAUTHORIZED" } : { status: "undisclosed", reason: "AUTHORITY_LAPSED" };
    },

    executor: {
      async commit(input: ExecutorInput): Promise<ExecutorOutcome> {
        const outcome = await forgetter.commit({ plan: input.plan, idempotencyKey: input.idempotencyKey });
        if (outcome.status === "refused") {
          return { status: "refused", reason: outcome.reason, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) };
        }
        if (outcome.status === "undisclosed") return { status: "committed", replayed: false, result: { undisclosed: outcome.reason } };
        return { status: "committed", replayed: outcome.replayed, result: { deleted: [...outcome.deleted], failed: [...outcome.failed] } };
      },
      reconcile: () => forgetter.reconcile(),
    },

    async reconcile() {
      // The lock is held from the probe through the verdict write, so a live commit is never
      // aborted under its own feet and deletions run under it, as in commit.
      let hold: LockHold | undefined;
      return journal.reconcile(async (record): Promise<ProbeOutcome> => {
        const m = FENCE_RESOURCE.exec(record.fence.resource);
        const ws = m?.[1];
        if (ws === undefined || !typed(ws, "workspace") || !isSubject(record.subject)) return { outcome: "indeterminate" };
        const bumpedByUs = (fence: { generation: number; lastOperationId: string | undefined }): boolean =>
          fence.generation === record.fence.generation + 1 && fence.lastOperationId === record.operationId;
        const fence = await readFence(ws);
        if (fence.generation === record.fence.generation) return { outcome: "not-applied" };
        if (!bumpedByUs(fence)) return { outcome: "indeterminate" };
        // Our own bump landed: finish the reviewed set, and only that set.
        const subject = record.subject;
        for (const t of subject.targets) {
          try { specFor(ws, t); } catch { return { outcome: "indeterminate" }; }
        }
        // The posture may have changed between our fence bump and the crash; never finish
        // then.
        if (hold === undefined || (await exclusionOf(ws)) !== subject.exclusion) return { outcome: "indeterminate" };
        if (!(await grantsRevoked(ws, subject))) return { outcome: "indeterminate" };
        return { outcome: "applied", result: await removeReviewed(ws, subject, "recovery", hold) };
      }, {
        owns: ownsFence,
        exclusive: async (record, settle) => {
          const ws = FENCE_RESOURCE.exec(record.fence.resource)?.[1];
          // A malformed resource has no lock; the probe reports it indeterminate.
          if (ws === undefined || !typed(ws, "workspace")) return settle();
          return store.withLock(exclusionPostureLockPath(ws), async (held) => {
            hold = held;
            await settle();
          });
        },
      });
    },
  };
  return forgetter;
}
