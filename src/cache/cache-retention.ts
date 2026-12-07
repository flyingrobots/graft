// Retention and budgets for the durable derived cache (G4.8).
//
// Admission is gated by per-view, per-workspace and global byte budgets and by a
// TTL; deletion never happens here. Maintenance only selects exact targets
// (excluded, stale, expired, then oldest over budget) and hands them to the G5.6
// pruner as a reviewed plan. See docs/design/SURFACE_g4-8-retention-and-budgets.md.

import { decodeTypedId } from "../identity/id-codec.js";
import { createIncarnationRecords } from "../mcp/incarnation-records.js";
import { createRecordStore, type RecordStore } from "../mcp/record-store.js";
import { isWorkspaceMetadata, type WorkspaceMetadata } from "../mcp/workspace-record-registry.js";
import { isConfidentialPath } from "../policy/confidential.js";
import { parseArtifactEnvelope, type ArtifactEnvelope, type ExpectedArtifactContext } from "./artifact-envelope.js";
import type { PolicyQuarantined } from "./cache-policy.js";
import type { CachePruner, PlanOutcome } from "./cache-prune.js";
import {
  copyContext,
  copyJson,
  copyTarget,
  producedEpoch,
  readFloor,
  type EpochCache,
  type EpochGetResult,
  type EpochPutResult,
} from "./capability-epoch.js";
import { CACHE_KINDS, storedGuard, type CacheKind, type JsonData } from "./incarnation-cache.js";

export type BudgetScope = "view" | "workspace" | "global";
export type EvictionReason = "excluded-input" | "stale-epoch" | "expired" | "over-budget";

export type RetainedPutResult =
  | EpochPutResult
  | { readonly status: "refused"; readonly reason: "budget-exceeded"; readonly scope: BudgetScope }
  | { readonly status: "refused"; readonly reason: "retention-invalid" };

export type RetainedGetResult =
  | EpochGetResult
  | { readonly status: "miss"; readonly reason: "expired" | "retention-invalid" };

export interface RetainedCache {
  put(context: ExpectedArtifactContext, kind: CacheKind, envelope: ArtifactEnvelope, payload: JsonData): Promise<RetainedPutResult>;
  get(context: ExpectedArtifactContext, kind: CacheKind, artifactId: string): Promise<RetainedGetResult>;
}

export interface RetentionOptions {
  readonly root: string;
  readonly now: () => Date;
  /** Per-view byte budget; the workspace budget and TTL come from the workspace metadata record. */
  readonly viewBudgetBytes?: number;
  readonly globalBudgetBytes?: number;
  /** Paths the current policy excludes; defaults to the confidential-path rule. */
  readonly isExcluded?: (workspaceRelativePath: string) => boolean;
}

export interface EvictionChoice {
  readonly target: string;
  readonly reason: EvictionReason;
}

export type MaintenancePlan =
  | { readonly status: "selected"; readonly evict: readonly EvictionChoice[] }
  | { readonly status: "refused"; readonly reason: "incarnation-not-attachable" | "retention-invalid" }
  | PolicyQuarantined;

export type MaintenancePrunePlan =
  | PlanOutcome
  | { readonly status: "nothing-to-evict" }
  | Exclude<MaintenancePlan, { readonly status: "selected" }>;

export interface CacheMaintenance {
  /** Read-only apart from the store's own quarantine of an invalid record. */
  plan(workspaceId: string, incarnationId: string): Promise<MaintenancePlan>;
  planPrune(workspaceId: string, incarnationId: string): Promise<MaintenancePrunePlan>;
}

export interface Limits {
  readonly workspaceBudgetBytes: number;
  readonly ttlMs: number;
}
export type LimitsRead =
  | { readonly status: "ok"; readonly limits: Limits }
  | { readonly status: "invalid" }
  | PolicyQuarantined;

export interface Entry {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly target: string;
  readonly bytes: number;
  readonly viewId: string;
  readonly envelope: ArtifactEnvelope;
  readonly payload: JsonData;
}

const DAY_MS = 86_400_000;
const ARTIFACT_FILE = /^(art_[0-9a-f]{32})\.json$/;
const byCodeUnit = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

function checkBudget(name: string, value: number | undefined): void {
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0)) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

function sizeOf(envelope: ArtifactEnvelope, payload: JsonData): number {
  return Buffer.byteLength(JSON.stringify({ envelope, payload }));
}

/** The retained layer's own wrapper inside the epoch payload; anything else has no readable age. */
export function retainedAt(payload: JsonData): { readonly at: number; readonly payload: JsonData } | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const keys = Object.keys(payload);
  if (keys.length !== 2 || !keys.includes("retainedAtMs") || !keys.includes("payload")) return undefined;
  const record = payload as Readonly<Record<string, JsonData>>;
  const at = record["retainedAtMs"];
  const inner = record["payload"];
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || inner === undefined) return undefined;
  return { at, payload: inner };
}

/** Unreadable or future-dated ages cannot be verified, so they count as expired. */
export function isExpired(at: number | undefined, nowMs: number, ttlMs: number): boolean {
  return at === undefined || at > nowMs || nowMs - at > ttlMs;
}

export async function readLimits(store: RecordStore, workspaceId: string, readOnly = false): Promise<LimitsRead> {
  const result = await store.read(
    `workspaces/${workspaceId}/metadata.json`,
    (value): value is WorkspaceMetadata => isWorkspaceMetadata(value) && value.workspaceId === workspaceId,
    { failClosedOnQuarantine: true, quarantine: !readOnly },
  );
  if (result.status === "quarantined") return { status: "quarantined", quarantinePath: result.quarantinePath, reason: result.reason };
  if (result.status === "absent") return { status: "invalid" };
  const { workspaceBudgetBytes, ttlDays } = result.data.retention;
  if (!Number.isSafeInteger(workspaceBudgetBytes) || workspaceBudgetBytes < 0) return { status: "invalid" };
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) return { status: "invalid" };
  return { status: "ok", limits: { workspaceBudgetBytes, ttlMs: ttlDays * DAY_MS } };
}

function isTypedDirName(name: string, kind: "workspace" | "incarnation"): boolean {
  try {
    decodeTypedId(name, kind);
    return true;
  } catch {
    return false;
  }
}

export async function scanIncarnation(store: RecordStore, workspaceId: string, incarnationId: string, readOnly = false): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (const kind of CACHE_KINDS) {
    const dir = `workspaces/${workspaceId}/incarnations/${incarnationId}/cache/${kind}`;
    const ids: string[] = [];
    for (const name of await store.listNames(dir)) {
      const hit = ARTIFACT_FILE.exec(name);
      if (hit?.[1] !== undefined) ids.push(hit[1]);
    }
    for (const id of ids.sort(byCodeUnit)) {
      const read = await store.read(`${dir}/${id}.json`, storedGuard(workspaceId, incarnationId, id), { failClosedOnQuarantine: true, quarantine: !readOnly });
      if (read.status !== "ok") continue; // absent or quarantined: not served, so not counted
      entries.push({
        workspaceId, incarnationId, target: `cache/${kind}/${id}`,
        bytes: sizeOf(read.data.envelope, read.data.payload),
        viewId: read.data.envelope.workspaceViewId, envelope: read.data.envelope, payload: read.data.payload,
      });
    }
  }
  return entries;
}

async function scanWorkspace(store: RecordStore, workspaceId: string): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const inc of await store.listNames(`workspaces/${workspaceId}/incarnations`)) {
    if (isTypedDirName(inc, "incarnation")) out.push(...(await scanIncarnation(store, workspaceId, inc)));
  }
  return out;
}

async function scanAll(store: RecordStore): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const ws of await store.listNames("workspaces")) {
    if (isTypedDirName(ws, "workspace")) out.push(...(await scanWorkspace(store, ws)));
  }
  return out;
}

const sum = (entries: readonly Entry[]): number => entries.reduce((n, e) => n + e.bytes, 0);
const queues = new Map<string, Promise<unknown>>();

/** Serializes work per store root so concurrent puts in this process cannot jointly overshoot a budget. */
function serialized<T>(root: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(root) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => undefined);
  queues.set(root, tail);
  void tail.then(() => {
    if (queues.get(root) === tail) queues.delete(root);
  });
  return run;
}

export function createRetainedCache(options: RetentionOptions & { readonly cache: EpochCache }): RetainedCache {
  const { cache, root, now, viewBudgetBytes, globalBudgetBytes } = options;
  checkBudget("viewBudgetBytes", viewBudgetBytes);
  checkBudget("globalBudgetBytes", globalBudgetBytes);
  const store = createRecordStore({ root });

  return {
    async put(context, kind, envelope, payload) {
      const ctx = copyContext(context);
      copyTarget(ctx);
      const parsed = parseArtifactEnvelope(envelope);
      if (!parsed.ok) throw new RangeError(`Invalid artifact envelope: ${parsed.reason}`);
      const data = copyJson(payload);
      return serialized(root, async (): Promise<RetainedPutResult> => {
        const loaded = await readLimits(store, ctx.workspaceId);
        if (loaded.status === "quarantined") return loaded;
        if (loaded.status === "invalid") return { status: "refused", reason: "retention-invalid" };
        const stored: JsonData = { retainedAtMs: now().getTime(), payload: data };
        const incoming = sizeOf(parsed.envelope, { grantEpoch: ctx.visibilityContext.grantEpoch, payload: stored });
        const target = `cache/${kind}/${parsed.envelope.artifactId}`;
        const scope = globalBudgetBytes === undefined
          ? await scanWorkspace(store, ctx.workspaceId)
          : await scanAll(store);
        const same = (e: Entry): boolean =>
          e.workspaceId === ctx.workspaceId && e.incarnationId === ctx.incarnationId && e.target === target;
        const existing = scope.find(same);
        if (existing === undefined || incoming > existing.bytes) {
          const others = scope.filter((e) => !same(e));
          const inWorkspace = others.filter((e) => e.workspaceId === ctx.workspaceId);
          const tiers: readonly (readonly [BudgetScope, number, number | undefined])[] = [
            ["view", sum(inWorkspace.filter((e) => e.viewId === ctx.workspaceViewId)), viewBudgetBytes],
            ["workspace", sum(inWorkspace), loaded.limits.workspaceBudgetBytes],
            ["global", sum(others), globalBudgetBytes],
          ];
          for (const [name, used, limit] of tiers) {
            if (limit !== undefined && used + incoming > limit) return { status: "refused", reason: "budget-exceeded", scope: name };
          }
        }
        // An expired or unreadable-age artifact can never be served, so a valid put may replace it.
        const replaceStale = (inner: JsonData): boolean => isExpired(retainedAt(inner)?.at, now().getTime(), loaded.limits.ttlMs);
        return cache.put(ctx, kind, parsed.envelope, stored, { replaceStale });
      });
    },

    async get(context, kind, artifactId) {
      const ctx = copyContext(context);
      const loaded = await readLimits(store, ctx.workspaceId);
      if (loaded.status === "quarantined") return loaded;
      if (loaded.status === "invalid") return { status: "miss", reason: "retention-invalid" };
      const got = await cache.get(ctx, kind, artifactId);
      if (got.status !== "hit") return got;
      // Judge age after the await so a slow read cannot serve past the TTL.
      const age = retainedAt(got.payload);
      if (age === undefined || isExpired(age.at, now().getTime(), loaded.limits.ttlMs)) return { status: "miss", reason: "expired" };
      return { status: "hit", envelope: got.envelope, payload: age.payload };
    },
  };
}

export function createCacheMaintenance(options: RetentionOptions & { readonly pruner: CachePruner }): CacheMaintenance {
  const { root, now, pruner, viewBudgetBytes, globalBudgetBytes } = options;
  checkBudget("viewBudgetBytes", viewBudgetBytes);
  checkBudget("globalBudgetBytes", globalBudgetBytes);
  const isExcluded = options.isExcluded ?? isConfidentialPath;
  const store = createRecordStore({ root });
  const incarnations = createIncarnationRecords({ root });

  async function plan(workspaceId: string, incarnationId: string): Promise<MaintenancePlan> {
    decodeTypedId(workspaceId, "workspace");
    decodeTypedId(incarnationId, "incarnation");
    if (!(await incarnations.canAttachDurableState(workspaceId, incarnationId))) {
      return { status: "refused", reason: "incarnation-not-attachable" };
    }
    const loaded = await readLimits(store, workspaceId);
    if (loaded.status === "quarantined") return loaded;
    if (loaded.status === "invalid") return { status: "refused", reason: "retention-invalid" };
    const everything = globalBudgetBytes === undefined ? await scanWorkspace(store, workspaceId) : await scanAll(store);
    const isMine = (e: Entry): boolean => e.workspaceId === workspaceId && e.incarnationId === incarnationId;
    const mine = everything.filter(isMine);
    const nowMs = now().getTime();

    const floors = new Map<string, number>();
    const chosen = new Map<string, EvictionChoice & { readonly at: number }>();
    const ages = new Map<string, number>();
    for (const entry of mine) {
      let floor = floors.get(entry.viewId);
      if (floor === undefined) {
        const read = await readFloor(store, { workspaceId, incarnationId, workspaceViewId: entry.viewId });
        if (read.status === "quarantined") return read;
        floor = read.minEpoch;
        floors.set(entry.viewId, floor);
      }
      const produced = producedEpoch(entry.payload);
      const age = produced === undefined ? undefined : retainedAt(produced.payload);
      const at = age?.at ?? -1;
      ages.set(entry.target, at);
      let reason: EvictionReason | undefined;
      if (entry.envelope.inputs.some((i) => isExcluded(i.workspaceRelativePath))) reason = "excluded-input";
      else if (produced === undefined || produced.epoch < floor) reason = "stale-epoch";
      else if (isExpired(age?.at, nowMs, loaded.limits.ttlMs)) reason = "expired";
      if (reason !== undefined) chosen.set(entry.target, { target: entry.target, reason, at });
    }

    // Budgets: shed this incarnation's oldest remaining artifacts until each tier fits.
    const remaining = (): Entry[] => everything.filter((e) => !(isMine(e) && chosen.has(e.target)));
    const shed = (inTier: (e: Entry) => boolean, limit: number): void => {
      while (sum(remaining().filter(inTier)) > limit) {
        const next = remaining()
          .filter((e) => inTier(e) && isMine(e))
          .sort((a, b) => (ages.get(a.target) ?? -1) - (ages.get(b.target) ?? -1) || byCodeUnit(a.target, b.target))[0];
        if (next === undefined) return;
        chosen.set(next.target, { target: next.target, reason: "over-budget", at: ages.get(next.target) ?? -1 });
      }
    };
    if (viewBudgetBytes !== undefined) {
      for (const viewId of [...new Set(mine.map((e) => e.viewId))].sort(byCodeUnit)) {
        shed((e) => e.workspaceId === workspaceId && e.viewId === viewId, viewBudgetBytes);
      }
    }
    shed((e) => e.workspaceId === workspaceId, loaded.limits.workspaceBudgetBytes);
    if (globalBudgetBytes !== undefined) shed(() => true, globalBudgetBytes);

    const rank: Record<EvictionReason, number> = { "excluded-input": 0, "stale-epoch": 1, expired: 2, "over-budget": 3 };
    const evict = [...chosen.values()]
      .sort((a, b) => rank[a.reason] - rank[b.reason] || a.at - b.at || byCodeUnit(a.target, b.target))
      .map((c): EvictionChoice => ({ target: c.target, reason: c.reason }));
    return { status: "selected", evict };
  }

  return {
    plan,
    async planPrune(workspaceId, incarnationId) {
      const selected = await plan(workspaceId, incarnationId);
      if (selected.status !== "selected") return selected;
      if (selected.evict.length === 0) return { status: "nothing-to-evict" };
      return pruner.plan({ workspaceId, incarnationId, select: { targets: selected.evict.map((e) => e.target) } });
    },
  };
}
