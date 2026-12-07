// Authorized, redacted cache inspection (G4.9).
//
// Read-only. A view grant learns about its own view's artifacts; only workspace
// authority sees per-view summaries. No source path, snapshot, payload or
// digest is ever returned, and nothing here deletes. See
// docs/design/SURFACE_g4-9-cache-inspection.md.

import { decodeTypedId } from "../identity/id-codec.js";
import { createIncarnationRecords } from "../mcp/incarnation-records.js";
import { createRecordStore, type RecordStore } from "../mcp/record-store.js";
import type { ResourceCapabilityStore } from "../daemon/resource-capabilities.js";
import type { AuthRefusal, SessionGrantRegistry } from "../daemon/session-auth.js";
import type { WorkspaceViewRegistry } from "../daemon/workspace-views.js";
import { isConfidentialPath } from "../policy/confidential.js";
import { producedEpoch, readFloor } from "./capability-epoch.js";
import {
  isExpired,
  readLimits,
  retainedAt,
  scanIncarnation,
  type Entry,
  type Limits,
} from "./cache-retention.js";
import type { CacheKind } from "./incarnation-cache.js";

export type ArtifactState = "servable" | "expired" | "stale-epoch" | "excluded-input";

export interface InspectedArtifact {
  readonly kind: CacheKind;
  readonly artifactId: string;
  readonly bytes: number;
  readonly transform: { readonly name: string; readonly version: string };
  readonly inputCount: number;
  readonly state: ArtifactState;
}

export interface ViewInspection {
  readonly ok: true;
  readonly scope: "view";
  readonly viewId: string;
  readonly artifacts: readonly InspectedArtifact[];
  readonly usage: { readonly bytes: number; readonly budgetBytes: number | null };
}

export interface WorkspaceInspection {
  readonly ok: true;
  readonly scope: "workspace";
  readonly workspaceId: string;
  readonly views: readonly { readonly viewId: string; readonly artifactCount: number; readonly bytes: number }[];
  readonly usage: { readonly bytes: number; readonly budgetBytes: number };
}

export type InspectionRefusal =
  | AuthRefusal
  | "not-granted"
  | "invalid-request"
  | "incarnation-not-attachable"
  | "retention-invalid"
  | "quarantined";

export type InspectionResult<T> = T | { readonly ok: false; readonly reason: InspectionRefusal };

export interface CacheInspector {
  inspectView(credential: string, viewId: string, incarnationId: string): Promise<InspectionResult<ViewInspection>>;
  inspectWorkspace(credential: string, workspaceId: string, incarnationId: string): Promise<InspectionResult<WorkspaceInspection>>;
}

export interface InspectorOptions {
  readonly root: string;
  readonly now: () => Date;
  readonly sessions: SessionGrantRegistry;
  readonly capabilities: ResourceCapabilityStore;
  readonly views: WorkspaceViewRegistry;
  readonly viewBudgetBytes?: number;
  readonly isExcluded?: (workspaceRelativePath: string) => boolean;
}

const refuse = (reason: InspectionRefusal) => ({ ok: false, reason }) as const;
const byCodeUnit = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

function validId(value: unknown, kind: "workspace" | "incarnation" | "view"): value is string {
  if (typeof value !== "string") return false;
  try {
    decodeTypedId(value, kind);
    return true;
  } catch {
    return false;
  }
}

type Floors = ReadonlyMap<string, number>;
type Gathered =
  | { readonly status: "ok"; readonly entries: readonly Entry[]; readonly floors: Floors; readonly limits: Limits }
  | { readonly status: "refused"; readonly reason: InspectionRefusal };

async function gather(
  store: RecordStore,
  incarnations: ReturnType<typeof createIncarnationRecords>,
  workspaceId: string,
  incarnationId: string,
  keep: (e: Entry) => boolean,
): Promise<Gathered> {
  if (!(await incarnations.canAttachDurableState(workspaceId, incarnationId))) {
    return { status: "refused", reason: "incarnation-not-attachable" };
  }
  const loaded = await readLimits(store, workspaceId);
  if (loaded.status === "quarantined") return { status: "refused", reason: "quarantined" };
  if (loaded.status === "invalid") return { status: "refused", reason: "retention-invalid" };
  const entries = (await scanIncarnation(store, workspaceId, incarnationId)).filter(keep);
  const floors = new Map<string, number>();
  for (const entry of entries) {
    if (floors.has(entry.viewId)) continue;
    const read = await readFloor(store, { workspaceId, incarnationId, workspaceViewId: entry.viewId });
    if (read.status === "quarantined") return { status: "refused", reason: "quarantined" };
    floors.set(entry.viewId, read.minEpoch);
  }
  return { status: "ok", entries, floors, limits: loaded.limits };
}

export function createCacheInspector(options: InspectorOptions): CacheInspector {
  const { root, now, sessions, capabilities, views } = options;
  const viewBudget = options.viewBudgetBytes;
  if (viewBudget !== undefined && !(Number.isSafeInteger(viewBudget) && viewBudget >= 0)) {
    throw new RangeError("viewBudgetBytes must be a non-negative safe integer");
  }
  const isExcluded = options.isExcluded ?? isConfidentialPath;
  const store = createRecordStore({ root });
  const incarnations = createIncarnationRecords({ root });

  const stateOf = (entry: Entry, floors: Floors, limits: Limits, nowMs: number): ArtifactState => {
    if (entry.envelope.inputs.some((i) => isExcluded(i.workspaceRelativePath))) return "excluded-input";
    const produced = producedEpoch(entry.payload);
    if (produced === undefined || produced.epoch < (floors.get(entry.viewId) ?? 0)) return "stale-epoch";
    return isExpired(retainedAt(produced.payload)?.at, nowMs, limits.ttlMs) ? "expired" : "servable";
  };

  const kindOf = (entry: Entry): CacheKind => entry.target.split("/")[1] as CacheKind;
  const artifactIdOf = (entry: Entry): string => entry.target.split("/")[2] ?? "";

  return {
    async inspectView(credential, viewId, incarnationId) {
      if (typeof credential !== "string" || !validId(viewId, "view") || !validId(incarnationId, "incarnation")) {
        return refuse("invalid-request");
      }
      const first = views.describe(credential, viewId);
      if (!first.ok) return refuse(first.reason);
      const { workspaceId } = first;
      const gathered = await gather(store, incarnations, workspaceId, incarnationId, (e) => e.viewId === viewId);
      if (gathered.status === "refused") return refuse(gathered.reason);
      // Judge age after the awaits, then re-check the live grant: a revoked or re-scoped grant discloses nothing.
      const nowMs = now().getTime();
      const second = views.describe(credential, viewId);
      if (!second.ok) return refuse(second.reason);
      const a = first.visibilityContext;
      const b = second.visibilityContext;
      if (second.workspaceId !== workspaceId || a.grantId !== b.grantId || a.grantEpoch !== b.grantEpoch
        || a.scopeDigest !== b.scopeDigest || a.policyDigest !== b.policyDigest) {
        return refuse("not-granted");
      }
      const artifacts = [...gathered.entries]
        .sort((x, y) => byCodeUnit(x.target, y.target))
        .map((e): InspectedArtifact => ({
          kind: kindOf(e),
          artifactId: artifactIdOf(e),
          bytes: e.bytes,
          transform: { name: e.envelope.transform.name, version: e.envelope.transform.version },
          inputCount: e.envelope.inputs.length,
          state: stateOf(e, gathered.floors, gathered.limits, nowMs),
        }));
      return {
        ok: true,
        scope: "view",
        viewId,
        artifacts,
        usage: { bytes: artifacts.reduce((n, x) => n + x.bytes, 0), budgetBytes: viewBudget ?? null },
      };
    },

    async inspectWorkspace(credential, workspaceId, incarnationId) {
      if (typeof credential !== "string" || !validId(workspaceId, "workspace") || !validId(incarnationId, "incarnation")) {
        return refuse("invalid-request");
      }
      const request = { capability: "workspace-read", action: "status", resources: [{ kind: "workspace", id: workspaceId }] };
      const first = capabilities.authorize(credential, request);
      if (!first.ok) return refuse(first.reason);
      const gathered = await gather(store, incarnations, workspaceId, incarnationId, () => true);
      if (gathered.status === "refused") return refuse(gathered.reason);
      const second = capabilities.authorize(credential, request);
      if (!second.ok) return refuse(second.reason);
      if (second.grantId !== first.grantId) return refuse("not-granted");
      const perView = new Map<string, { artifactCount: number; bytes: number }>();
      for (const e of gathered.entries) {
        const slot = perView.get(e.viewId) ?? { artifactCount: 0, bytes: 0 };
        slot.artifactCount += 1;
        slot.bytes += e.bytes;
        perView.set(e.viewId, slot);
      }
      const rows = [...perView.entries()].sort(([x], [y]) => byCodeUnit(x, y))
        .map(([viewId, v]) => ({ viewId, artifactCount: v.artifactCount, bytes: v.bytes }));
      return {
        ok: true,
        scope: "workspace",
        workspaceId,
        views: rows,
        usage: { bytes: rows.reduce((n, v) => n + v.bytes, 0), budgetBytes: gathered.limits.workspaceBudgetBytes },
      };
    },
  };
}

function exactOwn(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${where} must be an object`);
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`${where} must be a plain object`);
  const own = Object.keys(value);
  for (const key of own) if (!keys.includes(key)) throw new TypeError(`Unknown field ${key} in ${where}`);
  for (const key of keys) if (!own.includes(key)) throw new TypeError(`Missing field ${key} in ${where}`);
  return value as Record<string, unknown>;
}

const str = (v: unknown, where: string): void => {
  if (typeof v !== "string" || v.length === 0) throw new TypeError(`${where} must be a non-empty string`);
};
const count = (v: unknown, where: string): void => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new TypeError(`${where} must be a non-negative integer`);
};

/** Throws on an unknown, inherited or missing field; a closed-shape check for every inspection result. */
export function assertCacheInspectionShape(value: unknown): void {
  if (typeof value !== "object" || value === null) throw new TypeError("result must be an object");
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("result must be a plain object");
  const ok = (value as { ok?: unknown }).ok;
  if (ok === false) {
    str(exactOwn(value, ["ok", "reason"], "result")["reason"], "reason");
    return;
  }
  const scope = (value as { scope?: unknown }).scope;
  if (scope === "view") {
    const r = exactOwn(value, ["ok", "scope", "viewId", "artifacts", "usage"], "result");
    str(r["viewId"], "viewId");
    if (!Array.isArray(r["artifacts"])) throw new TypeError("artifacts must be an array");
    for (const a of r["artifacts"] as unknown[]) {
      const e = exactOwn(a, ["kind", "artifactId", "bytes", "transform", "inputCount", "state"], "artifact");
      str(e["kind"], "kind");
      str(e["artifactId"], "artifactId");
      count(e["bytes"], "bytes");
      count(e["inputCount"], "inputCount");
      const t = exactOwn(e["transform"], ["name", "version"], "transform");
      str(t["name"], "transform.name");
      str(t["version"], "transform.version");
      if (!["servable", "expired", "stale-epoch", "excluded-input"].includes(e["state"] as string)) throw new TypeError("Unknown state");
    }
    const u = exactOwn(r["usage"], ["bytes", "budgetBytes"], "usage");
    count(u["bytes"], "usage.bytes");
    if (u["budgetBytes"] !== null) count(u["budgetBytes"], "usage.budgetBytes");
    return;
  }
  if (scope === "workspace") {
    const r = exactOwn(value, ["ok", "scope", "workspaceId", "views", "usage"], "result");
    str(r["workspaceId"], "workspaceId");
    if (!Array.isArray(r["views"])) throw new TypeError("views must be an array");
    for (const v of r["views"] as unknown[]) {
      const e = exactOwn(v, ["viewId", "artifactCount", "bytes"], "view");
      str(e["viewId"], "viewId");
      count(e["artifactCount"], "artifactCount");
      count(e["bytes"], "bytes");
    }
    const u = exactOwn(r["usage"], ["bytes", "budgetBytes"], "usage");
    count(u["bytes"], "usage.bytes");
    count(u["budgetBytes"], "usage.budgetBytes");
    return;
  }
  throw new TypeError("Unknown result shape");
}
