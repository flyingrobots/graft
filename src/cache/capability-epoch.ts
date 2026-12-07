// Capability-epoch invalidation (G4.5).
//
// A cached artifact is served only if it was produced under a grant epoch at or
// above its view's durable floor and is requested under one too. Raising the
// floor (revocation, scope narrowing) turns every older artifact into a miss;
// nothing is filtered, because input-provenance filtering is not proven yet.
// The producing epoch rides in the stored payload so the envelope and artifact
// IDs are unchanged. See docs/design/SURFACE_g4-5-capability-epoch-invalidation.md.

import { decodeTypedId } from "../identity/id-codec.js";
import {
  RecordGenerationConflictError,
  createRecordStore,
  type RecordStore,
  type RecordStoreOptions,
} from "../mcp/record-store.js";
import type { ArtifactEnvelope, ExpectedArtifactContext } from "./artifact-envelope.js";
import type { CacheKind, JsonData } from "./incarnation-cache.js";
import type { PolicyCache, PolicyGetResult, PolicyPutResult, PolicyQuarantined } from "./cache-policy.js";

export interface EpochTarget {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly workspaceViewId: string;
}

export type EpochPutResult = PolicyPutResult | { readonly status: "refused"; readonly reason: "stale-epoch" };

export type EpochGetResult =
  | PolicyGetResult
  | PolicyQuarantined
  | { readonly status: "miss"; readonly reason: "stale-epoch" | "epoch-unrecorded" };

export type RaiseFloorResult =
  | { readonly status: "raised" | "unchanged"; readonly minEpoch: number }
  | { readonly status: "refused"; readonly reason: "floor-regression"; readonly minEpoch: number }
  | PolicyQuarantined;

export interface EpochPutOptions {
  /** Extra replacement rule over the inner payload of a current-epoch artifact (for example, expiry). */
  readonly replaceStale?: (innerPayload: JsonData) => boolean;
}

export interface EpochCache {
  put(context: ExpectedArtifactContext, kind: CacheKind, envelope: ArtifactEnvelope, payload: JsonData, options?: EpochPutOptions): Promise<EpochPutResult>;
  get(context: ExpectedArtifactContext, kind: CacheKind, artifactId: string): Promise<EpochGetResult>;
  /** Host-side invalidation: artifacts produced below `minEpoch` for the view stop being served. Never lowers. */
  raiseFloor(target: EpochTarget, minEpoch: number): Promise<RaiseFloorResult>;
}

interface FloorRecord {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly workspaceViewId: string;
  readonly minEpoch: number;
}

const MAX_DEPTH = 64;
const FLOOR_KEYS = ["schemaVersion", "workspaceId", "incarnationId", "workspaceViewId", "minEpoch"];

function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function ownString(source: unknown, key: string): string {
  if (typeof source !== "object" || source === null || !Object.hasOwn(source, key)) {
    throw new TypeError(`Missing own field: ${key}`);
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined || !("value" in descriptor) || typeof descriptor.value !== "string") {
    throw new TypeError(`Field must be an own string: ${key}`);
  }
  return descriptor.value;
}

function ownValue(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null || !Object.hasOwn(source, key)) {
    throw new TypeError(`Missing own field: ${key}`);
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined || !("value" in descriptor)) throw new TypeError(`Field must be a data property: ${key}`);
  return descriptor.value as unknown;
}

/** One read of the caller's context into plain data; nothing later touches the caller's object. */
export function copyContext(context: unknown): ExpectedArtifactContext {
  const visibility = ownValue(context, "visibilityContext");
  const grantEpoch = ownValue(visibility, "grantEpoch");
  if (!isEpoch(grantEpoch)) throw new TypeError("grantEpoch must be a non-negative safe integer");
  const transform = ownValue(context, "transform");
  return {
    workspaceId: ownString(context, "workspaceId"),
    incarnationId: ownString(context, "incarnationId"),
    workspaceViewId: ownString(context, "workspaceViewId"),
    visibilityContext: {
      grantId: ownString(visibility, "grantId"),
      grantEpoch,
      scopeDigest: ownString(visibility, "scopeDigest"),
      policyDigest: ownString(visibility, "policyDigest"),
    },
    transform: { name: ownString(transform, "name"), version: ownString(transform, "version") },
  };
}

export function copyTarget(target: unknown): EpochTarget {
  const copy = {
    workspaceId: ownString(target, "workspaceId"),
    incarnationId: ownString(target, "incarnationId"),
    workspaceViewId: ownString(target, "workspaceViewId"),
  };
  decodeTypedId(copy.workspaceId, "workspace");
  decodeTypedId(copy.incarnationId, "incarnation");
  decodeTypedId(copy.workspaceViewId, "view");
  return copy;
}

export function copyJson(value: unknown, depth = 0): JsonData {
  if (depth > MAX_DEPTH) throw new TypeError("Cache payload is nested too deeply");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Cache payload numbers must be finite");
    return value;
  }
  if (Array.isArray(value)) {
    const out: JsonData[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, i);
      if (d === undefined || !("value" in d)) throw new TypeError("Cache payload arrays must be dense data");
      out.push(copyJson(d.value, depth + 1));
    }
    return out;
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("Cache payload must not have symbol keys");
    const out: Record<string, JsonData> = {};
    for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!d.enumerable) continue;
      if (!("value" in d)) throw new TypeError("Cache payload must not have accessors");
      Object.defineProperty(out, key, { value: copyJson(d.value, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  throw new TypeError("Cache payload must be plain JSON data");
}

function floorPath(target: EpochTarget): string {
  return `workspaces/${target.workspaceId}/incarnations/${target.incarnationId}/cache/epoch-floors/${target.workspaceViewId}.json`;
}

/** Records are read by key, so the IDs inside must match the key. */
function floorGuard(target: EpochTarget) {
  return (value: unknown): value is FloorRecord => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    if (keys.length !== FLOOR_KEYS.length || !FLOOR_KEYS.every((k) => keys.includes(k))) return false;
    const r = value as Record<string, unknown>;
    return r["schemaVersion"] === 1
      && r["workspaceId"] === target.workspaceId
      && r["incarnationId"] === target.incarnationId
      && r["workspaceViewId"] === target.workspaceViewId
      && isEpoch(r["minEpoch"]);
  };
}

export type FloorRead = { readonly status: "ok"; readonly generation: number; readonly minEpoch: number } | PolicyQuarantined;

export async function readFloor(store: RecordStore, target: EpochTarget, readOnly = false): Promise<FloorRead> {
  const result = await store.read(floorPath(target), floorGuard(target), { failClosedOnQuarantine: true, quarantine: !readOnly });
  if (result.status === "quarantined") return { status: "quarantined", quarantinePath: result.quarantinePath, reason: result.reason };
  if (result.status === "absent") return { status: "ok", generation: 0, minEpoch: 0 };
  return { status: "ok", generation: result.generation, minEpoch: result.data.minEpoch };
}

export function producedEpoch(payload: JsonData): { readonly epoch: number; readonly payload: JsonData } | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const keys = Object.keys(payload);
  if (keys.length !== 2 || !keys.includes("grantEpoch") || !keys.includes("payload")) return undefined;
  const record = payload as Readonly<Record<string, JsonData>>;
  const epoch = record["grantEpoch"];
  const inner = record["payload"];
  if (!isEpoch(epoch) || inner === undefined) return undefined;
  return { epoch, payload: inner };
}

export function createEpochCache(options: { readonly cache: PolicyCache; readonly floors: RecordStoreOptions }): EpochCache {
  const { cache } = options;
  const store = createRecordStore(options.floors);

  return {
    async put(context, kind, envelope, payload, putOptions) {
      const ctx = copyContext(context);
      const target = copyTarget(ctx);
      const data = copyJson(payload);
      const floor = await readFloor(store, target);
      if (floor.status === "quarantined") return floor;
      if (ctx.visibilityContext.grantEpoch < floor.minEpoch) return { status: "refused", reason: "stale-epoch" };
      // The floor only rises, so an artifact produced below this floor can never be served again:
      // a valid put may replace it (#511) instead of reporting `exists`.
      const replaceStale = (existing: JsonData): boolean => {
        const produced = producedEpoch(existing);
        return produced === undefined || produced.epoch < floor.minEpoch || (putOptions?.replaceStale?.(produced.payload) ?? false);
      };
      return cache.put(ctx, kind, envelope, { grantEpoch: ctx.visibilityContext.grantEpoch, payload: data }, { replaceStale });
    },

    async get(context, kind, artifactId) {
      const ctx = copyContext(context);
      const target = copyTarget(ctx);
      const floor = await readFloor(store, target);
      if (floor.status === "quarantined") return floor;
      if (ctx.visibilityContext.grantEpoch < floor.minEpoch) return { status: "miss", reason: "stale-epoch" };
      const got = await cache.get(ctx, kind, artifactId);
      if (got.status !== "hit") return got;
      // Re-read after the await: a raise completing meanwhile must still revoke this artifact.
      const fresh = await readFloor(store, target);
      if (fresh.status === "quarantined") return fresh;
      if (ctx.visibilityContext.grantEpoch < fresh.minEpoch) return { status: "miss", reason: "stale-epoch" };
      const produced = producedEpoch(got.payload);
      if (produced === undefined) return { status: "miss", reason: "epoch-unrecorded" };
      if (produced.epoch < fresh.minEpoch) return { status: "miss", reason: "stale-epoch" };
      return { status: "hit", envelope: got.envelope, payload: produced.payload };
    },

    async raiseFloor(rawTarget, minEpoch) {
      const target = copyTarget(rawTarget);
      if (!isEpoch(minEpoch)) throw new TypeError("minEpoch must be a non-negative safe integer");
      for (;;) {
        const current = await readFloor(store, target);
        if (current.status === "quarantined") return current;
        if (minEpoch < current.minEpoch) return { status: "refused", reason: "floor-regression", minEpoch: current.minEpoch };
        if (minEpoch === current.minEpoch && current.generation > 0) return { status: "unchanged", minEpoch };
        const record: FloorRecord = { schemaVersion: 1, ...target, minEpoch };
        try {
          await store.write(floorPath(target), record, { expectedGeneration: current.generation, failClosedOnQuarantine: true });
          return { status: "raised", minEpoch };
        } catch (error: unknown) {
          if (!(error instanceof RecordGenerationConflictError)) throw error;
        }
      }
    },
  };
}
