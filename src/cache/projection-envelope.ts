// Projection artifact envelope (G11.4).
//
// A document projection is stored under the incarnation and view that produced it.
// Its envelope wraps the G4.1 artifact envelope and records the source snapshot, the
// converter identity, the projection options and the policy context. The transform
// version is derived from the converter and options, so the artifact ID changes
// whenever either does. Pure: no storage, no I/O.
// See docs/design/SURFACE_g11-4-projection-artifact-envelope.md.

import * as crypto from "node:crypto";
import { encodeCanonicalCbor, type CborValue } from "../echo/canonical-cbor.js";
import { parsePageProvenance, type PageProvenance } from "../adapters/pdf-page-provenance.js";
import {
  buildArtifactEnvelope,
  checkArtifactAttach,
  parseArtifactEnvelope,
  type ArtifactEnvelope,
  type ArtifactInput,
  type ExpectedArtifactContext,
} from "./artifact-envelope.js";
import { copyJson } from "./capability-epoch.js";
import type { JsonData } from "./incarnation-cache.js";
import type { VisibilityContext } from "../daemon/workspace-views.js";

export interface ProjectionConverter {
  readonly name: "pdftotext";
  readonly version: string;
  /** SHA-256 of the converter executable, or null when it could not be read. */
  readonly sha256: string | null;
}

export interface ProjectionLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxMemoryBytes: number;
}

export interface ProjectionOptions {
  readonly projection: "page-provenance";
  readonly convertedFormat: "text";
  readonly limits: ProjectionLimits;
}

export interface ProjectionEnvelope {
  readonly schemaVersion: 1;
  readonly kind: "document-projection-envelope";
  readonly sourceFormat: "pdf";
  readonly converter: ProjectionConverter;
  readonly options: ProjectionOptions;
  readonly optionsDigest: string;
  readonly artifact: ArtifactEnvelope;
}

/** The context a projection is built for, and the context a later reader expects. */
export interface ProjectionExpectation {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly workspaceViewId: string;
  readonly visibilityContext: VisibilityContext;
  readonly input: ArtifactInput;
  readonly converter: ProjectionConverter;
  readonly options: ProjectionOptions;
}

export type ProjectionAttachMismatch =
  | "envelope-invalid"
  | "workspace-mismatch"
  | "incarnation-mismatch"
  | "view-mismatch"
  | "policy-mismatch"
  | "visibility-mismatch"
  | "source-mismatch"
  | "converter-mismatch"
  | "options-mismatch";

export type ProjectionAttachResult = { readonly ok: true } | { readonly ok: false; readonly reason: ProjectionAttachMismatch };

export interface StoredProjection {
  /** The G4.2 cache envelope: the projection's artifact envelope. */
  readonly envelope: ArtifactEnvelope;
  readonly payload: JsonData;
}

export interface ParsedStoredProjection {
  readonly envelope: ProjectionEnvelope;
  readonly provenance: Extract<PageProvenance, { outcome: "projected" }>;
}

export const PROJECTION_TRANSFORM_NAME = "document-projection";

const SHA256 = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ARTIFACT_ID = /^art_[0-9a-f]{32}$/;

type Plain = Record<string, JsonData>;

function plain(value: JsonData | undefined): Plain | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Plain) : null;
}

function exact(value: Plain | null, keys: readonly string[]): value is Plain {
  if (value === null) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}

function copyOrNull(value: unknown): JsonData | null {
  try {
    return copyJson(value);
  } catch {
    return null;
  }
}

function positiveInt(value: JsonData | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function converterOf(value: JsonData | undefined): ProjectionConverter | null {
  const c = plain(value);
  if (!exact(c, ["name", "version", "sha256"])) return null;
  const { name, version, sha256 } = c;
  if (name !== "pdftotext" || typeof version !== "string" || version === "") return null;
  if (!(sha256 === null || (typeof sha256 === "string" && SHA256.test(sha256)))) return null;
  return { name, version, sha256 };
}

function optionsOf(value: JsonData | undefined): ProjectionOptions | null {
  const o = plain(value);
  if (!exact(o, ["projection", "convertedFormat", "limits"])) return null;
  const limits = plain(o["limits"]);
  if (o["projection"] !== "page-provenance" || o["convertedFormat"] !== "text") return null;
  if (!exact(limits, ["timeoutMs", "maxOutputBytes", "maxMemoryBytes"])) return null;
  const { timeoutMs, maxOutputBytes, maxMemoryBytes } = limits;
  if (!positiveInt(timeoutMs) || !positiveInt(maxOutputBytes) || !positiveInt(maxMemoryBytes)) return null;
  return { projection: "page-provenance", convertedFormat: "text", limits: { timeoutMs, maxOutputBytes, maxMemoryBytes } };
}

function sha256Of(value: CborValue): string {
  return `sha256:${crypto.createHash("sha256").update(encodeCanonicalCbor(value)).digest("hex")}`;
}

function optionsDigestOf(o: ProjectionOptions): string {
  return sha256Of({
    projection: o.projection,
    convertedFormat: o.convertedFormat,
    limits: { timeoutMs: o.limits.timeoutMs, maxOutputBytes: o.limits.maxOutputBytes, maxMemoryBytes: o.limits.maxMemoryBytes },
  });
}

function transformOf(converter: ProjectionConverter, optionsDigest: string): { name: string; version: string } {
  const version = sha256Of({
    converter: { name: converter.name, version: converter.version, sha256: converter.sha256 },
    optionsDigest,
  });
  return { name: PROJECTION_TRANSFORM_NAME, version };
}

function freshArtifact(e: ArtifactEnvelope): ArtifactEnvelope {
  return {
    schemaVersion: 1,
    artifactId: e.artifactId,
    workspaceId: e.workspaceId,
    incarnationId: e.incarnationId,
    workspaceViewId: e.workspaceViewId,
    visibilityContextDigest: e.visibilityContextDigest,
    policyDigest: e.policyDigest,
    inputs: e.inputs.map((i) => ({
      workspaceRelativePath: i.workspaceRelativePath,
      snapshot: {
        fileIdentity: i.snapshot.fileIdentity,
        size: i.snapshot.size,
        mtimeNs: i.snapshot.mtimeNs,
        sha256: i.snapshot.sha256,
        stability: "stable",
      },
    })),
    transform: { name: e.transform.name, version: e.transform.version },
  };
}

/** Validates a copied expectation once; throws RangeError. The caller's object is not read again. */
function expectationOf(value: unknown): ProjectionExpectation {
  const copy = copyOrNull(value);
  const e = plain(copy ?? undefined);
  if (!exact(e, ["workspaceId", "incarnationId", "workspaceViewId", "visibilityContext", "input", "converter", "options"])) {
    throw new RangeError("Invalid projection context shape");
  }
  const { workspaceId, incarnationId, workspaceViewId } = e;
  const visibility = plain(e["visibilityContext"]);
  const input = plain(e["input"]);
  const converter = converterOf(e["converter"]);
  const options = optionsOf(e["options"]);
  if (typeof workspaceId !== "string" || typeof incarnationId !== "string" || typeof workspaceViewId !== "string") {
    throw new RangeError("Invalid projection IDs");
  }
  if (!exact(visibility, ["grantId", "grantEpoch", "scopeDigest", "policyDigest"])) throw new RangeError("Invalid visibility context");
  const { grantId, grantEpoch, scopeDigest, policyDigest } = visibility;
  if (
    typeof grantId !== "string" || typeof scopeDigest !== "string" || typeof policyDigest !== "string" ||
    typeof grantEpoch !== "number" || !Number.isSafeInteger(grantEpoch) || grantEpoch < 0
  ) throw new RangeError("Invalid visibility context");
  if (!exact(input, ["workspaceRelativePath", "snapshot"])) throw new RangeError("Invalid projection input");
  const snapshot = plain(input["snapshot"]);
  if (!exact(snapshot, ["fileIdentity", "size", "mtimeNs", "sha256", "stability"])) throw new RangeError("Invalid projection input");
  if (converter === null) throw new RangeError("Invalid converter identity");
  if (options === null) throw new RangeError("Invalid projection options");
  // The artifact envelope parser owns path and snapshot validation.
  return {
    workspaceId, incarnationId, workspaceViewId,
    visibilityContext: { grantId, grantEpoch, scopeDigest, policyDigest },
    input: input as unknown as ArtifactInput,
    converter, options,
  };
}

/** Throws RangeError on any invalid input. Inputs are deep-copied once; nothing is echoed. */
export function buildProjectionEnvelope(params: ProjectionExpectation): ProjectionEnvelope {
  const e = expectationOf(params);
  const optionsDigest = optionsDigestOf(e.options);
  const artifact = buildArtifactEnvelope({
    workspaceId: e.workspaceId,
    incarnationId: e.incarnationId,
    workspaceViewId: e.workspaceViewId,
    visibilityContext: e.visibilityContext,
    inputs: [e.input],
    transform: transformOf(e.converter, optionsDigest),
  });
  const built: ProjectionEnvelope = {
    schemaVersion: 1,
    kind: "document-projection-envelope",
    sourceFormat: "pdf",
    converter: e.converter,
    options: e.options,
    optionsDigest,
    artifact,
  };
  const parsed = parseProjectionEnvelope(built);
  if (parsed === null) throw new RangeError("Invalid projection envelope");
  return parsed;
}

/** Strict: deep-copies and validates once, returns a fresh envelope or null. */
export function parseProjectionEnvelope(value: unknown): ProjectionEnvelope | null {
  const copy = copyOrNull(value);
  const d = plain(copy ?? undefined);
  if (!exact(d, ["schemaVersion", "kind", "sourceFormat", "converter", "options", "optionsDigest", "artifact"])) return null;
  if (d["schemaVersion"] !== 1 || d["kind"] !== "document-projection-envelope" || d["sourceFormat"] !== "pdf") return null;
  const converter = converterOf(d["converter"]);
  const options = optionsOf(d["options"]);
  const optionsDigest = d["optionsDigest"];
  if (converter === null || options === null || typeof optionsDigest !== "string" || !DIGEST.test(optionsDigest)) return null;
  if (optionsDigest !== optionsDigestOf(options)) return null;
  const parsed = parseArtifactEnvelope(d["artifact"]);
  if (!parsed.ok || parsed.envelope.inputs.length !== 1) return null;
  const expectedTransform = transformOf(converter, optionsDigest);
  if (parsed.envelope.transform.name !== expectedTransform.name || parsed.envelope.transform.version !== expectedTransform.version) return null;
  return {
    schemaVersion: 1,
    kind: "document-projection-envelope",
    sourceFormat: "pdf",
    converter,
    options,
    optionsDigest,
    artifact: freshArtifact(parsed.envelope),
  };
}

/** The G4.2 cache context for this projection, with the derived transform. */
export function projectionCacheContext(expected: ProjectionExpectation): ExpectedArtifactContext {
  const e = expectationOf(expected);
  return {
    workspaceId: e.workspaceId,
    incarnationId: e.incarnationId,
    workspaceViewId: e.workspaceViewId,
    visibilityContext: e.visibilityContext,
    transform: transformOf(e.converter, optionsDigestOf(e.options)),
  };
}

/** Any mismatch is a miss, never a filter. Checks run in a fixed order. */
export function checkProjectionAttach(envelope: ProjectionEnvelope, expected: ProjectionExpectation): ProjectionAttachResult {
  const e = expectationOf(expected);
  const env = parseProjectionEnvelope(envelope);
  if (env === null) return { ok: false, reason: "envelope-invalid" };
  // Transform consistency is a parse invariant, so the base check uses the envelope's own transform.
  const base = checkArtifactAttach(env.artifact, {
    workspaceId: e.workspaceId,
    incarnationId: e.incarnationId,
    workspaceViewId: e.workspaceViewId,
    visibilityContext: e.visibilityContext,
    transform: env.artifact.transform,
  });
  if (!base.ok) return { ok: false, reason: base.reason as ProjectionAttachMismatch };
  const source = env.artifact.inputs[0];
  const want = buildArtifactEnvelope({
    workspaceId: e.workspaceId, incarnationId: e.incarnationId, workspaceViewId: e.workspaceViewId,
    visibilityContext: e.visibilityContext, inputs: [e.input], transform: env.artifact.transform,
  });
  const wantInput = want.inputs[0];
  if (wantInput === undefined || source === undefined || sha256Of(inputCbor(source)) !== sha256Of(inputCbor(wantInput))) {
    return { ok: false, reason: "source-mismatch" };
  }
  if (
    env.converter.version !== e.converter.version ||
    env.converter.sha256 !== e.converter.sha256
  ) return { ok: false, reason: "converter-mismatch" };
  if (env.optionsDigest !== optionsDigestOf(e.options)) return { ok: false, reason: "options-mismatch" };
  return { ok: true };
}

function inputCbor(i: ArtifactInput): CborValue {
  const s = i.snapshot;
  return {
    workspaceRelativePath: i.workspaceRelativePath,
    snapshot: { fileIdentity: s.fileIdentity, size: s.size, mtimeNs: s.mtimeNs, sha256: s.sha256, stability: s.stability },
  };
}

type Projected = Extract<PageProvenance, { outcome: "projected" }>;

function projectedOf(value: unknown, converter: ProjectionConverter): Projected | null {
  const p = parsePageProvenance(value);
  if (p?.outcome !== "projected") return null;
  if (p.converter.version !== converter.version || p.converter.sha256 !== converter.sha256) return null;
  return p;
}

/** Only a projected result is storable. Throws RangeError. Returns fresh plain data. */
export function toStoredProjection(envelope: ProjectionEnvelope, provenance: PageProvenance): StoredProjection {
  const env = parseProjectionEnvelope(envelope);
  if (env === null) throw new RangeError("Invalid projection envelope");
  const projected = projectedOf(provenance, env.converter);
  if (projected === null) throw new RangeError("Only projected provenance from the envelope's converter is storable");
  return {
    envelope: env.artifact,
    payload: copyJson({ projection: env, provenance: projected }),
  };
}

/**
 * Validates a stored record read under `artifactId`. The record must describe exactly that artifact:
 * the cache envelope, the embedded projection envelope and the key all agree. Null means the record
 * is unusable; a reader that found one under an existing key treats it as quarantine and fails closed.
 */
export function parseStoredProjection(value: unknown, artifactId: string): ParsedStoredProjection | null {
  if (!ARTIFACT_ID.test(artifactId)) return null;
  const copy = copyOrNull(value);
  const d = plain(copy ?? undefined);
  if (!exact(d, ["envelope", "payload"])) return null;
  const payload = plain(d["payload"]);
  if (!exact(payload, ["projection", "provenance"])) return null;
  const cacheEnvelope = parseArtifactEnvelope(d["envelope"]);
  const envelope = parseProjectionEnvelope(payload["projection"]);
  if (!cacheEnvelope.ok || envelope === null) return null;
  if (cacheEnvelope.envelope.artifactId !== artifactId || envelope.artifact.artifactId !== artifactId) return null;
  const provenance = projectedOf(payload["provenance"], envelope.converter);
  if (provenance === null) return null;
  return { envelope, provenance };
}
