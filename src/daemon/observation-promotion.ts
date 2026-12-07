// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

// Deterministic observation promotion (G3.4).
// See docs/design/SURFACE_g3-4-observation-promotion.md.

import { deriveTypedId } from "../identity/id-codec.js";
import type { IncarnationRecords, IncarnationStatus } from "../mcp/incarnation-records.js";
import type { RecordReadResult } from "../mcp/record-store.js";
import { RecordQuarantinedError } from "../mcp/record-store.js";
import type { ExclusionRegistry } from "../mcp/record-repositories.js";
import type { WorkspaceMetadata, WorkspaceRecordRegistry } from "../mcp/workspace-record-registry.js";
import { deriveWorkspaceId } from "../mcp/workspace-registry.js";
import type { SessionGrantRegistry } from "./session-auth.js";

const INCARNATION_SCHEMA = "graft-incarnation";
const CACHE_POLICIES = ["metadata-only", "derived-content", "no-store"] as const;
const DEFAULT_BUDGET_BYTES = 100 * 1024 * 1024;
const DEFAULT_TTL_DAYS = 30;
const STATUSES: readonly IncarnationStatus[] = ["confirmed", "suspect", "replaced", "unknown"];

export type PromotionKind = "git" | "directory";

export type PromotionDecision =
  | { readonly promote: true; readonly kind: PromotionKind }
  | { readonly promote: false; readonly reason: "ad-hoc-ephemeral" | "no-store" };

/**
 * The contract's v1 table. Only a Git workspace under a granted root and an
 * explicitly opened non-Git root register; everything else, including a
 * resolution kind this code does not know, stays ephemeral.
 */
export function decidePromotion(resolutionKind: string, cachePolicy: string): PromotionDecision {
  const kind: PromotionKind | null = resolutionKind === "authorized-discovered-git-workspace"
    ? "git"
    : resolutionKind === "scoped-directory-workspace" ? "directory" : null;
  if (kind === null) return { promote: false, reason: "ad-hoc-ephemeral" };
  if (cachePolicy === "no-store") return { promote: false, reason: "no-store" };
  return { promote: true, kind };
}

export type NotPromotedReason =
  | "operation-failed" | "ad-hoc-ephemeral" | "no-store" | "invalid-observation" | "authorization-lost"
  | "excluded" | "exclusions-unavailable" | "workspace-unavailable" | "store-unavailable";

const REASONS: readonly NotPromotedReason[] = [
  "operation-failed", "ad-hoc-ephemeral", "no-store", "invalid-observation", "authorization-lost",
  "excluded", "exclusions-unavailable", "workspace-unavailable", "store-unavailable",
];

/** Refusals that describe store state; the grant is re-checked before one is returned. */
const REVEALING: ReadonlySet<NotPromotedReason> = new Set<NotPromotedReason>([
  "excluded", "exclusions-unavailable", "workspace-unavailable",
]);

export type PromotionOutcome =
  | {
      readonly status: "registered";
      readonly change: "created" | "observed";
      readonly workspaceId: string;
      readonly incarnationId: string;
      readonly incarnationStatus: IncarnationStatus;
    }
  | { readonly status: "not-promoted"; readonly reason: NotPromotedReason };

/** Host-supplied facts about the workspace an operation just succeeded in. */
export interface ObservationRequest {
  readonly credential: string;
  readonly resolutionKind: string;
  /** Must be a root the grant was issued, and equal `canonicalRoot`. */
  readonly grantRoot: string;
  readonly canonicalRoot: string;
  /** Required for a Git workspace, refused for an opened directory. */
  readonly gitCommonDir?: string | undefined;
  readonly displayName: string;
  readonly installationId: string;
  readonly platformNamespace: string;
  readonly volumeNamespace: string;
  readonly cachePolicy: string;
}

export interface ObservationPromotionDeps {
  readonly sessions: SessionGrantRegistry;
  readonly workspaces: WorkspaceRecordRegistry;
  readonly incarnations: IncarnationRecords;
  readonly exclusions: { get(options?: { readonly quarantine?: boolean }): Promise<RecordReadResult<ExclusionRegistry>> };
  readonly now: () => string;
}

interface Snapshot {
  readonly credential: string;
  readonly resolutionKind: string;
  readonly grantRoot: string;
  readonly canonicalRoot: string;
  readonly gitCommonDir: string | undefined;
  readonly displayName: string;
  readonly installationId: string;
  readonly platformNamespace: string;
  readonly volumeNamespace: string;
  readonly cachePolicy: string;
}

const REQUIRED_KEYS = [
  "credential", "resolutionKind", "grantRoot", "canonicalRoot", "displayName", "installationId",
  "platformNamespace", "volumeNamespace", "cachePolicy",
] as const;

/**
 * One deep copy of the caller's object as null-prototype plain data: own data
 * properties only (no getters, no symbols), string values only, exact keys. An
 * own `__proto__` key is copied as data and then fails the key check. The caller's
 * object is never read again.
 */
function snapshot(input: unknown): Snapshot | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  if (Object.getOwnPropertySymbols(input).length > 0) return null;
  const copy: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !("value" in descriptor)) return null;
    const value: unknown = descriptor.value;
    if (value === undefined && key === "gitCommonDir") continue;
    if (typeof value !== "string") return null;
    Object.defineProperty(copy, key, { value, enumerable: true, writable: true, configurable: true });
  }
  const keys = Object.keys(copy);
  const allowed = new Set<string>([...REQUIRED_KEYS, "gitCommonDir"]);
  if (keys.some((key) => !allowed.has(key))) return null;
  for (const key of REQUIRED_KEYS) if (!Object.hasOwn(copy, key)) return null;
  const field = (key: string): string => copy[key] ?? "";
  return {
    credential: field("credential"),
    resolutionKind: field("resolutionKind"),
    grantRoot: field("grantRoot"),
    canonicalRoot: field("canonicalRoot"),
    gitCommonDir: Object.hasOwn(copy, "gitCommonDir") ? field("gitCommonDir") : undefined,
    displayName: field("displayName"),
    installationId: field("installationId"),
    platformNamespace: field("platformNamespace"),
    volumeNamespace: field("volumeNamespace"),
    cachePolicy: field("cachePolicy"),
  };
}

const notPromoted = (reason: NotPromotedReason): PromotionOutcome => ({ status: "not-promoted", reason });

function firstIncarnationId(workspaceId: string): string {
  return deriveTypedId("incarnation", [INCARNATION_SCHEMA, 1, workspaceId, "first-observation"]);
}

class Refusal extends Error {
  constructor(readonly reason: NotPromotedReason) {
    super(reason);
  }
}

async function promote(deps: ObservationPromotionDeps, snap: Snapshot | null): Promise<PromotionOutcome> {
  if (snap === null) return notPromoted("invalid-observation");
  if (!(CACHE_POLICIES as readonly string[]).includes(snap.cachePolicy)) return notPromoted("invalid-observation");
  const decision = decidePromotion(snap.resolutionKind, snap.cachePolicy);
  if (!decision.promote) return notPromoted(decision.reason);

  const authorized = (): boolean => {
    const auth = deps.sessions.authenticate(snap.credential);
    return auth.ok && auth.grant.roots.includes(snap.grantRoot);
  };
  const refuse = (reason: NotPromotedReason): never => {
    throw new Refusal(REVEALING.has(reason) && !authorized() ? "authorization-lost" : reason);
  };
  const requireAuthorized = (): void => {
    if (!authorized()) throw new Refusal("authorization-lost");
  };
  const checkExclusion = async (workspaceId: string): Promise<void> => {
    const registry = await deps.exclusions.get({ quarantine: false });
    requireAuthorized();
    if (registry.status === "quarantined") refuse("exclusions-unavailable");
    if (registry.status === "ok" && registry.data.excludedWorkspaceIds.includes(workspaceId)) refuse("excluded");
  };

  try {
    requireAuthorized();
    if (snap.canonicalRoot !== snap.grantRoot) return notPromoted("invalid-observation");
    if (decision.kind === "git" ? snap.gitCommonDir === undefined : snap.gitCommonDir !== undefined) {
      return notPromoted("invalid-observation");
    }
    const workspaceId = deriveWorkspaceId({
      installationId: snap.installationId,
      platformNamespace: snap.platformNamespace,
      volumeNamespace: snap.volumeNamespace,
      workspaceKind: decision.kind,
      canonicalIdentityComponents: snap.gitCommonDir === undefined ? [snap.canonicalRoot] : [snap.canonicalRoot, snap.gitCommonDir],
    });
    await checkExclusion(workspaceId);

    const observedAt = deps.now();
    if (!Number.isFinite(Date.parse(observedAt))) throw new RangeError("clock returned a non-ISO time");
    let existing = await deps.workspaces.get(workspaceId);
    let change: "created" | "observed" = "observed";
    let incarnationId = firstIncarnationId(workspaceId);
    if (existing.status === "absent") {
      if (await deps.workspaces.hasQuarantined(workspaceId)) refuse("workspace-unavailable");
      requireAuthorized();
      await ensureIncarnation(deps, workspaceId, incarnationId, snap, observedAt);
      requireAuthorized();
      const created = await deps.workspaces.create(newMetadata(workspaceId, incarnationId, snap, observedAt));
      if (created.status === "created") change = "created";
      else existing = await deps.workspaces.get(workspaceId);
    }
    if (change === "observed") {
      if (existing.status !== "ok") return refuse("workspace-unavailable");
      incarnationId = existing.data.incarnationId;
      requireAuthorized();
      await ensureIncarnation(deps, workspaceId, incarnationId, snap, observedAt);
      requireAuthorized();
      const touched = await deps.workspaces.touchObserved(workspaceId, observedAt);
      if (touched.status === "absent" || touched.status === "quarantined") refuse("workspace-unavailable");
    }
    // An exclusion that landed during the write wins; exclusion preserves records, so nothing is deleted.
    await checkExclusion(workspaceId);
    requireAuthorized();
    const record = await deps.incarnations.get(workspaceId, incarnationId);
    if (record.status !== "ok") return refuse("workspace-unavailable");
    return {
      status: "registered",
      change,
      workspaceId,
      incarnationId,
      incarnationStatus: record.data.incarnationStatus,
    };
  } catch (error: unknown) {
    if (error instanceof Refusal) return notPromoted(error.reason);
    if (error instanceof RecordQuarantinedError) return notPromoted("workspace-unavailable");
    return notPromoted("store-unavailable");
  }
}

function newMetadata(workspaceId: string, incarnationId: string, snap: Snapshot, observedAt: string): WorkspaceMetadata {
  return {
    schemaVersion: 1,
    workspaceId,
    displayName: snap.displayName,
    canonicalRoot: snap.canonicalRoot,
    ...(snap.gitCommonDir === undefined ? {} : { gitCommonDir: snap.gitCommonDir }),
    sanitizedRemotes: [],
    incarnationId,
    historyBindingIds: [],
    storage: { registry: "graft-managed", cache: "graft-managed" },
    createdAt: observedAt,
    lastObservedAt: observedAt,
    retention: { cachePolicy: snap.cachePolicy, workspaceBudgetBytes: DEFAULT_BUDGET_BYTES, ttlDays: DEFAULT_TTL_DAYS },
  };
}

/**
 * Create-only. An observation proves nothing about replacement, so a new
 * incarnation starts `unknown` and cannot attach durable state until a later
 * slice confirms it. A quarantined record is not recreated (create fails closed).
 */
async function ensureIncarnation(
  deps: ObservationPromotionDeps,
  workspaceId: string,
  incarnationId: string,
  snap: Snapshot,
  observedAt: string,
): Promise<void> {
  const current = await deps.incarnations.get(workspaceId, incarnationId);
  if (current.status === "quarantined") throw new Refusal("workspace-unavailable");
  if (current.status === "ok") return;
  await deps.incarnations.create({
    schemaVersion: 1,
    workspaceId,
    incarnationId,
    incarnationStatus: "unknown",
    evidence: {
      canonicalRoot: snap.canonicalRoot,
      ...(snap.gitCommonDir === undefined ? {} : { gitCommonDir: snap.gitCommonDir }),
    },
    createdAt: observedAt,
    updatedAt: observedAt,
  });
}

/**
 * Runs `run`, and only when it succeeded (`ok === true`) registers the workspace
 * it ran in. The operation's own outcome is returned untouched beside a fresh
 * promotion outcome; a promotion that cannot complete never fails the operation.
 */
export async function observeAfterSuccess<T extends { readonly ok: boolean }>(
  deps: ObservationPromotionDeps,
  request: ObservationRequest,
  run: () => Promise<T>,
): Promise<{ readonly outcome: T; readonly promotion: PromotionOutcome }> {
  const snap = snapshot(request);
  const outcome = await run();
  if (outcome.ok !== true) return { outcome, promotion: notPromoted("operation-failed") };
  return { outcome, promotion: await promote(deps, snap) };
}

function ownKeysAre(value: object, keys: readonly string[]): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((key, i) => key === want[i]);
}

const isString = (value: unknown): value is string => typeof value === "string";

/** Strict guard: exact own fields only, string ids, no inherited or unknown members. */
export function isPromotionOutcome(value: unknown): value is PromotionOutcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record["status"] === "not-promoted") {
    return ownKeysAre(value, ["status", "reason"]) && REASONS.includes(record["reason"] as NotPromotedReason);
  }
  return record["status"] === "registered"
    && ownKeysAre(value, ["status", "change", "workspaceId", "incarnationId", "incarnationStatus"])
    && (record["change"] === "created" || record["change"] === "observed")
    && isString(record["workspaceId"]) && isString(record["incarnationId"])
    && STATUSES.includes(record["incarnationStatus"] as IncarnationStatus);
}
