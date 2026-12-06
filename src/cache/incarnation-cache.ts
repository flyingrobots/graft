// Incarnation-partitioned durable cache layout (G4.2).
//
// Artifacts live under workspaces/<workspace-id>/incarnations/<incarnation-id>/cache/<kind>/,
// and every read and write also requires an exact envelope match and a confirmed
// incarnation. Storage is the record store, so writes are fenced, private and
// symlink-safe. See docs/design/SURFACE_g4-2-incarnation-partitioned-layout.md.

import { decodeTypedId } from "../identity/id-codec.js";
import { createIncarnationRecords } from "../mcp/incarnation-records.js";
import {
  RecordGenerationConflictError,
  RecordQuarantinedError,
  createRecordStore,
  type RecordStoreOptions,
} from "../mcp/record-store.js";
import {
  checkArtifactAttach,
  parseArtifactEnvelope,
  type ArtifactEnvelope,
  type AttachMismatch,
  type ExpectedArtifactContext,
} from "./artifact-envelope.js";

export const CACHE_KINDS = ["outlines", "documents", "maps"] as const;
export type CacheKind = (typeof CACHE_KINDS)[number];

export type JsonData = null | boolean | number | string | readonly JsonData[] | { readonly [key: string]: JsonData };

export type CachePutResult =
  | { readonly status: "created" }
  | { readonly status: "exists" }
  | { readonly status: "refused"; readonly reason: AttachMismatch | "incarnation-not-attachable" };

export type CacheGetResult =
  | { readonly status: "hit"; readonly envelope: ArtifactEnvelope; readonly payload: JsonData }
  | { readonly status: "miss"; readonly reason: "absent" | AttachMismatch | "incarnation-not-attachable" }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface CachePutOptions {
  /**
   * Host-side decision on an existing artifact's stored payload. When it returns true the artifact is
   * replaced at the observed generation; otherwise the put reports `exists`. Never called on the read path.
   */
  readonly replaceStale?: (existingPayload: JsonData) => boolean;
}

export interface IncarnationCache {
  /** Create-only unless `replaceStale` allows replacing. Throws RangeError on a malformed envelope, kind or payload; a quarantined slot throws. */
  put(
    context: ExpectedArtifactContext,
    kind: CacheKind,
    envelope: ArtifactEnvelope,
    payload: JsonData,
    options?: CachePutOptions,
  ): Promise<CachePutResult>;
  /** A mismatch is a miss, never a filtered result. */
  get(context: ExpectedArtifactContext, kind: CacheKind, artifactId: string): Promise<CacheGetResult>;
}

interface StoredArtifact {
  readonly envelope: ArtifactEnvelope;
  readonly payload: JsonData;
}

const ARTIFACT_ID = /^art_[0-9a-f]{32}$/;
const MAX_DEPTH = 64;

function isJsonData(value: unknown, depth = 0): value is JsonData {
  if (depth > MAX_DEPTH) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return (value as unknown[]).every((item) => isJsonData(item, depth + 1));
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.values(value as Record<string, unknown>).every((item) => isJsonData(item, depth + 1));
  }
  return false;
}

function checkKind(kind: string): asserts kind is CacheKind {
  if (!(CACHE_KINDS as readonly string[]).includes(kind)) throw new RangeError(`Unknown cache kind: ${kind}`);
}

function checkArtifactId(id: string): void {
  if (!ARTIFACT_ID.test(id)) throw new RangeError("Malformed artifact id");
}

export function artifactPath(workspaceId: string, incarnationId: string, kind: CacheKind, artifactId: string): string {
  decodeTypedId(workspaceId, "workspace");
  decodeTypedId(incarnationId, "incarnation");
  return `workspaces/${workspaceId}/incarnations/${incarnationId}/cache/${kind}/${artifactId}.json`;
}

export function storedGuard(workspaceId: string, incarnationId: string, artifactId: string) {
  return (value: unknown): value is StoredArtifact => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    if (keys.length !== 2 || !keys.includes("envelope") || !keys.includes("payload")) return false;
    const record = value as Record<string, unknown>;
    const parsed = parseArtifactEnvelope(record["envelope"]);
    return parsed.ok
      && parsed.envelope.workspaceId === workspaceId
      && parsed.envelope.incarnationId === incarnationId
      && parsed.envelope.artifactId === artifactId
      && isJsonData(record["payload"]);
  };
}

export function createIncarnationCache(options: RecordStoreOptions): IncarnationCache {
  const store = createRecordStore(options);
  const incarnations = createIncarnationRecords(options);

  return {
    async put(context, kind, envelope, payload, putOptions) {
      checkKind(kind);
      const parsed = parseArtifactEnvelope(envelope);
      if (!parsed.ok) throw new RangeError(`Invalid artifact envelope: ${parsed.reason}`);
      if (!isJsonData(payload)) throw new RangeError("Cache payload must be JSON data");
      const attach = checkArtifactAttach(parsed.envelope, context);
      if (!attach.ok) return { status: "refused", reason: attach.reason };
      const rel = artifactPath(context.workspaceId, context.incarnationId, kind, parsed.envelope.artifactId);
      if (!(await incarnations.canAttachDurableState(context.workspaceId, context.incarnationId))) {
        return { status: "refused", reason: "incarnation-not-attachable" };
      }
      const sibling = await store.findQuarantine(rel);
      if (sibling !== undefined) throw new RecordQuarantinedError(rel, sibling);
      const record = { envelope: parsed.envelope, payload };
      const guard = storedGuard(context.workspaceId, context.incarnationId, parsed.envelope.artifactId);
      for (;;) {
        try {
          await store.write(rel, record, { expectedGeneration: 0, failClosedOnQuarantine: true });
          return { status: "created" };
        } catch (error: unknown) {
          if (!(error instanceof RecordGenerationConflictError)) throw error;
        }
        // Only a record that passes the strict guard counts as an existing artifact;
        // an invalid one is quarantined by this read and reported, never accepted.
        const existing = await store.read(rel, guard, { failClosedOnQuarantine: true });
        if (existing.status === "quarantined") throw new RecordQuarantinedError(rel, existing.quarantinePath);
        if (existing.status === "absent") continue;
        if (!(putOptions?.replaceStale?.(existing.data.payload) ?? false)) return { status: "exists" };
        try {
          await store.write(rel, record, { expectedGeneration: existing.generation, failClosedOnQuarantine: true });
          return { status: "created" };
        } catch (error: unknown) {
          // Lost to another writer: judge the new record, not the one we saw.
          if (!(error instanceof RecordGenerationConflictError)) throw error;
        }
      }
    },

    async get(context, kind, artifactId) {
      checkKind(kind);
      checkArtifactId(artifactId);
      const rel = artifactPath(context.workspaceId, context.incarnationId, kind, artifactId);
      if (!(await incarnations.canAttachDurableState(context.workspaceId, context.incarnationId))) {
        return { status: "miss", reason: "incarnation-not-attachable" };
      }
      const sibling = await store.findQuarantine(rel);
      if (sibling !== undefined) {
        return { status: "quarantined", quarantinePath: sibling, reason: "artifact has a quarantined copy" };
      }
      const read = await store.read(
        rel,
        storedGuard(context.workspaceId, context.incarnationId, artifactId),
        { failClosedOnQuarantine: true },
      );
      if (read.status === "absent") return { status: "miss", reason: "absent" };
      if (read.status === "quarantined") return { status: "quarantined", quarantinePath: read.quarantinePath, reason: read.reason };
      const attach = checkArtifactAttach(read.data.envelope, context);
      if (!attach.ok) return { status: "miss", reason: attach.reason };
      return { status: "hit", envelope: read.data.envelope, payload: read.data.payload };
    },
  };
}
