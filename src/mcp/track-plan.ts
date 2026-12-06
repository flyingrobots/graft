// G6.3 track-plan builder. Pure planning over enumerated files; the only I/O is
// the bounded scanner. See docs/design/SURFACE_g6-3-track-plan-builder.md.

import * as fs from "node:fs";
import picomatch from "picomatch";
import {
  buildOperationPlan,
  type OperationPlan,
  type PlanRejection,
} from "../contracts/operation-plan.js";
import { checkRepoLocalBindingScope } from "../contracts/repo-local-scope.js";
import type { CapabilityDecision, ResourceCapabilityStore } from "../daemon/resource-capabilities.js";
import type { CborValue } from "../echo/canonical-cbor.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";

export interface FileEntry {
  /** Path relative to the workspace root, forward slashes. */
  readonly path: string;
  readonly bytes: number;
}

export type MaintenanceMode = "session-bound" | "durable-grant";

export interface TrackPlanInput {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly trackingScopeId: string;
  readonly historyBindingId: string;
  readonly scope: { readonly root: string; readonly include: readonly string[]; readonly exclude: readonly string[] };
  readonly entries: readonly FileEntry[];
  /** True when the enumeration was cut short; the plan is then refused. */
  readonly truncated?: boolean | undefined;
  readonly maintenanceMode: MaintenanceMode;
  readonly grantId?: string | undefined;
  readonly grantEpoch: number;
  readonly retentionDays: number;
  readonly storage: "graft-managed";
  /** `.graftignore` patterns, relative to the scope root. */
  readonly graftignore?: readonly string[] | undefined;
  /** Files larger than this are ignored as `large`. */
  readonly maxFileBytes: number;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export type TrackPlanRejection =
  | PlanRejection
  | "MALFORMED_INPUT"
  | "INVALID_ID"
  | "REPO_LOCAL_UNSUPPORTED"
  | "STORAGE_MISMATCH"
  | "INVALID_CONSENT"
  | "PARTIAL_SCOPE"
  | "INVALID_SCOPE"
  | "INVALID_MAINTENANCE"
  | "INVALID_RETENTION"
  | "ESTIMATE_INCOMPLETE"
  | "NOTHING_TO_TRACK";

export type TrackPlanResult =
  | { readonly ok: true; readonly plan: OperationPlan }
  | { readonly ok: false; readonly reason: TrackPlanRejection; readonly detail?: string | undefined };

const fail = (reason: TrackPlanRejection, detail?: string): TrackPlanResult =>
  detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };

const MATCH = { dot: true } as const;
const CATEGORY_PATTERNS: readonly (readonly [string, string])[] = [
  ["vcs", "**/{.git,.hg,.svn}/**"],
  ["vendor", "**/{node_modules,vendor}/**"],
  ["generated", "**/{dist,build,out,coverage,target}/**"],
];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTyped = (v: unknown, kind: IdKind): boolean => {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
};
const isRelative = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && !v.startsWith("/") && !v.includes("\\") && !v.includes("\0")
  && !/^[A-Za-z]:/.test(v) && !v.split("/").includes("..");
const isGlobs = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every(isRelative);
const isCanonicalTime = (v: unknown): v is string =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const isCanonicalPath = (v: unknown): v is string =>
  isRelative(v) && v.split("/").every((seg) => seg !== "" && seg !== ".");
const isEntry = (e: unknown): e is FileEntry =>
  isObject(e) && isCanonicalPath(e["path"]) && typeof e["bytes"] === "number" && Number.isSafeInteger(e["bytes"]) && e["bytes"] >= 0;
const GRANT_ID = /^[a-z][a-z0-9_]{2,127}$/;

function normalizeRoot(root: string): string {
  const parts = root.split("/").filter((p) => p !== "" && p !== ".");
  return parts.length === 0 ? "." : parts.join("/");
}

interface Tally { files: number; bytes: number }

/** The explicit acknowledgement a repo-local plan needs; stronger than managed tracking. */
export interface RepoLocalConsent {
  readonly scope: "repo-local-history";
  readonly targetWriteAcknowledged: true;
}

export type RepoLocalTrackPlanInput = Omit<TrackPlanInput, "storage"> & {
  readonly storage: "repo-local";
  readonly consent: RepoLocalConsent;
};

const REPO_LOCAL_CONSENT_KEYS = ["scope", "targetWriteAcknowledged"];

/** Own properties only: inherited, unknown or mistyped fields are refused. */
function isRepoLocalConsent(v: unknown): v is RepoLocalConsent {
  if (!isObject(v)) return false;
  const keys = Object.keys(v).sort();
  if (keys.length !== REPO_LOCAL_CONSENT_KEYS.length || keys.some((k, i) => k !== REPO_LOCAL_CONSENT_KEYS[i])) return false;
  return v["scope"] === "repo-local-history" && v["targetWriteAcknowledged"] === true;
}

export function buildTrackPlan(input: TrackPlanInput): TrackPlanResult {
  if (typeof (input as unknown) !== "object" || (input as unknown) === null) return fail("MALFORMED_INPUT");
  if ((input.storage as string) !== "graft-managed") return fail("REPO_LOCAL_UNSUPPORTED");
  return buildCore(input, false);
}

/**
 * Repo-local plan (G9.4): full-worktree scope only, closed consent, exact
 * target writes, and `workspace-mutate-target` required at commit.
 */
export function buildRepoLocalTrackPlan(input: RepoLocalTrackPlanInput): TrackPlanResult {
  if (typeof (input as unknown) !== "object" || (input as unknown) === null) return fail("MALFORMED_INPUT");
  if ((input.storage as string) !== "repo-local") return fail("STORAGE_MISMATCH");
  if (!isRepoLocalConsent(input.consent)) return fail("INVALID_CONSENT");
  return buildCore({ ...input, storage: "graft-managed" }, true);
}

function buildCore(input: TrackPlanInput, repoLocal: boolean): TrackPlanResult {
  const ids: readonly (readonly [unknown, IdKind])[] = [
    [input.workspaceId, "workspace"], [input.incarnationId, "incarnation"],
    [input.trackingScopeId, "trackingScope"], [input.historyBindingId, "historyBinding"],
  ];
  if (ids.some(([v, kind]) => !isTyped(v, kind))) return fail("INVALID_ID");

  if (repoLocal) {
    // The guard spells the whole worktree root as ""; the builder spells it ".".
    const guarded = isObject(input.scope) && input.scope.root === "." ? { ...input.scope, root: "" } : input.scope;
    const verdict = checkRepoLocalBindingScope({
      historyBindingId: input.historyBindingId, storage: "repo-local", scope: guarded,
    });
    if (!verdict.ok) {
      return verdict.code === "PARTIAL_SCOPE" ? fail("PARTIAL_SCOPE") : fail("INVALID_SCOPE", verdict.code);
    }
  }
  const scope = input.scope;
  if (!isObject(scope) || (!isRelative(scope.root) && scope.root !== ".") || !isGlobs(scope.include) || !isGlobs(scope.exclude)) {
    return fail("INVALID_SCOPE");
  }
  const graftignore = input.graftignore ?? [];
  if (!isGlobs(graftignore)) return fail("INVALID_SCOPE", "graftignore");

  const mode = input.maintenanceMode as string;
  if (mode !== "session-bound" && mode !== "durable-grant") return fail("INVALID_MAINTENANCE");
  if (mode === "durable-grant" ? typeof input.grantId !== "string" || !GRANT_ID.test(input.grantId) : input.grantId !== undefined) {
    return fail("INVALID_MAINTENANCE", "grant");
  }
  if (!Number.isSafeInteger(input.grantEpoch) || input.grantEpoch < 0) return fail("MALFORMED_INPUT", "grantEpoch");
  if (!Number.isSafeInteger(input.retentionDays) || input.retentionDays < 0) return fail("INVALID_RETENTION");
  if (!Number.isSafeInteger(input.maxFileBytes) || input.maxFileBytes < 0) return fail("MALFORMED_INPUT", "maxFileBytes");
  if (!isCanonicalTime(input.createdAt) || !isCanonicalTime(input.expiresAt)) return fail("BAD_TIMESTAMP");

  if (input.truncated === true) return fail("ESTIMATE_INCOMPLETE");
  if (!Array.isArray(input.entries)) return fail("MALFORMED_INPUT", "entries");
  const entries: readonly FileEntry[] = input.entries;
  const seen = new Set<string>();
  for (const e of entries as readonly unknown[]) {
    if (!isEntry(e) || seen.has(e.path)) return fail("MALFORMED_INPUT", "entries");
    seen.add(e.path);
  }

  const root = normalizeRoot(scope.root);
  const prefix = root === "." ? "" : `${root}/`;
  const include = scope.include.length === 0 ? undefined : picomatch([...scope.include], MATCH);
  const exclude = scope.exclude.length === 0 ? undefined : picomatch([...scope.exclude], MATCH);
  const ignoredByFile = graftignore.length === 0 ? undefined : picomatch([...graftignore], MATCH);
  const categories = CATEGORY_PATTERNS.map(([name, glob]) => [name, picomatch(glob, MATCH)] as const);

  const estimate: Tally = { files: 0, bytes: 0 };
  const ignored = new Map<string, Tally>();
  const ignore = (category: string, bytes: number): void => {
    const t = ignored.get(category) ?? { files: 0, bytes: 0 };
    ignored.set(category, { files: t.files + 1, bytes: t.bytes + bytes });
  };
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) continue;
    const rel = entry.path.slice(prefix.length);
    if (rel === "" || include?.(rel) === false || exclude?.(rel) === true) continue;
    const category = categories.find(([, match]) => match(rel))?.[0];
    if (category !== undefined) { ignore(category, entry.bytes); continue; }
    if (ignoredByFile?.(rel) === true) { ignore("graftignore", entry.bytes); continue; }
    if (entry.bytes > input.maxFileBytes) { ignore("large", entry.bytes); continue; }
    estimate.files += 1;
    estimate.bytes += entry.bytes;
  }
  if (estimate.files === 0) return fail("NOTHING_TO_TRACK");

  const ignoredOut: Record<string, CborValue> = {};
  for (const [name, tally] of [...ignored.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    ignoredOut[name] = { files: tally.files, bytes: tally.bytes };
  }

  const provider = repoLocal
    ? `.graft/history/${input.historyBindingId}/provider`
    : `workspaces/${input.workspaceId}/history/${input.historyBindingId}/provider`;
  const preconditions: Record<string, CborValue> = {
    workspaceId: input.workspaceId,
    incarnationId: input.incarnationId,
    trackingScopeId: input.trackingScopeId,
    historyBindingId: input.historyBindingId,
    grantEpoch: input.grantEpoch,
    historyStorage: repoLocal ? "repo-local" : "graft-managed",
    maintenanceMode: mode,
    scope: { root, include: [...scope.include], exclude: [...scope.exclude] },
    maxFileBytes: input.maxFileBytes,
    graftignore: [...graftignore],
    ignored: ignoredOut,
    retentionDays: input.retentionDays,
    estimate: { files: estimate.files, bytes: estimate.bytes },
  };
  if (input.grantId !== undefined) preconditions["grantId"] = input.grantId;
  if (repoLocal) {
    preconditions["scopeAuthority"] = "full-worktree";
    preconditions["requiredCapability"] = "workspace-mutate-target";
    preconditions["consentScope"] = "repo-local-history";
  }
  const bindingRecord = `workspaces/${input.workspaceId}/history/${input.historyBindingId}/binding`;
  const writeTargets = repoLocal ? [provider, ".graft/manifest.json", bindingRecord] : [provider];

  const built = buildOperationPlan({
    operation: "track",
    workspaceId: input.workspaceId,
    incarnationId: input.incarnationId,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    preconditions,
    effects: { targets: [...writeTargets, input.historyBindingId], writeTargets, targetRepoMutation: repoLocal, retainedArtifacts: [] },
    residualRecords: [],
    approval: { scope: repoLocal ? "enable_repo_local_history" : "enable_structural_history", audience: "graft-daemon" },
  });
  return built.ok ? built : fail(built.reason, built.detail);
}

export type RepoLocalAuthDecision = CapabilityDecision | { readonly ok: false; readonly reason: "not-repo-local" };

/**
 * Commit-time gate for a repo-local track plan: a live grant must hold
 * `workspace-mutate-target` for the plan's workspace. Anything that is not a
 * repo-local track plan is refused before the store is consulted.
 */
export function authorizeRepoLocalTrackPlan(
  capabilities: ResourceCapabilityStore,
  credential: string,
  plan: OperationPlan,
): RepoLocalAuthDecision {
  const repoLocal = isObject(plan) && plan.operation === "track"
    && isObject(plan.preconditions) && plan.preconditions["historyStorage"] === "repo-local"
    && plan.preconditions["requiredCapability"] === "workspace-mutate-target"
    && plan.effects.targetRepoMutation && typeof plan.workspaceId === "string";
  if (!repoLocal) return { ok: false, reason: "not-repo-local" };
  return capabilities.authorize(credential, {
    capability: "workspace-mutate-target",
    action: "mutate",
    resources: [{ kind: "workspace", id: plan.workspaceId }],
  });
}

export interface ScanLimits {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
}
export interface ScanResult {
  readonly entries: FileEntry[];
  readonly truncated: boolean;
}

/** Bounded walk (files under .git or node_modules are listed but not counted toward maxEntries): never follows symlinks, skips special files, sorted by byte order. */
export function scanWorkspaceFiles(root: string, limits: ScanLimits = {}): ScanResult {
  const maxEntries = limits.maxEntries ?? 200_000;
  const maxDepth = limits.maxDepth ?? 64;
  const entries: FileEntry[] = [];
  const state = { truncated: false };
  let counted = 0;
  const halted = (): boolean => state.truncated;

  const walk = (dir: string, rel: string, depth: number, bulk: boolean): void => {
    if (halted()) return;
    if (depth > maxDepth) { state.truncated = true; return; }
    const names = fs.readdirSync(dir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const name of names) {
      if (halted()) return;
      const abs = `${dir}/${name}`;
      const relPath = rel === "" ? name : `${rel}/${name}`;
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(abs, relPath, depth + 1, bulk || name === ".git" || name === "node_modules");
      else if (st.isFile()) {
        if (!bulk) {
          if (counted >= maxEntries) { state.truncated = true; return; }
          counted += 1;
        }
        entries.push({ path: relPath, bytes: st.size });
      }
    }
  };
  walk(root, "", 0, false);
  return { entries, truncated: state.truncated };
}
