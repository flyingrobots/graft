// Artifact envelope (G4.1).
//
// Every durable derived artifact carries one envelope naming the workspace,
// incarnation, stable view, visibility context digest, policy digest, per-input
// snapshot and transform. An artifact attaches only under the exact view and
// incarnation that produced it. Pure: no storage, no I/O.
// See docs/design/SURFACE_g4-1-artifact-envelope.md.

import * as crypto from "node:crypto";
import { checkRootRelativePath, compareUtf8 } from "../contracts/workspace-scope.js";
import { encodeCanonicalCbor, type CborValue } from "../echo/canonical-cbor.js";
import { decodeTypedId } from "../identity/id-codec.js";
import type { VisibilityContext } from "../daemon/workspace-views.js";

export interface ArtifactSnapshot {
  readonly fileIdentity: string;
  readonly size: number;
  /** Decimal nanoseconds since the epoch; a string because it exceeds 2^53. */
  readonly mtimeNs: string;
  readonly sha256: string | null;
  /** An unstable snapshot is never cached, so only "stable" is representable. */
  readonly stability: "stable";
}

export interface ArtifactInput {
  readonly workspaceRelativePath: string;
  readonly snapshot: ArtifactSnapshot;
}

export interface ArtifactTransform {
  readonly name: string;
  readonly version: string;
}

export interface ArtifactEnvelope {
  readonly schemaVersion: 1;
  readonly artifactId: string;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly workspaceViewId: string;
  readonly visibilityContextDigest: string;
  readonly policyDigest: string;
  readonly inputs: readonly ArtifactInput[];
  readonly transform: ArtifactTransform;
}

export interface BuildArtifactParams {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly workspaceViewId: string;
  readonly visibilityContext: VisibilityContext;
  readonly inputs: readonly ArtifactInput[];
  readonly transform: ArtifactTransform;
}

export type ParseArtifactResult =
  | { readonly ok: true; readonly envelope: ArtifactEnvelope }
  | { readonly ok: false; readonly reason: string };

export type AttachMismatch =
  | "workspace-mismatch"
  | "incarnation-mismatch"
  | "view-mismatch"
  | "visibility-mismatch"
  | "policy-mismatch"
  | "transform-mismatch";

export type AttachResult = { readonly ok: true } | { readonly ok: false; readonly reason: AttachMismatch };

export interface ExpectedArtifactContext {
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly workspaceViewId: string;
  readonly visibilityContext: VisibilityContext;
  readonly transform: ArtifactTransform;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ARTIFACT_ID = /^art_[0-9a-f]{32}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

function sha256Of(value: CborValue): string {
  return `sha256:${crypto.createHash("sha256").update(encodeCanonicalCbor(value)).digest("hex")}`;
}

function contextDigest(context: VisibilityContext): string {
  // Grant ID and epoch are per session; the cache must outlive a session, so they are not bound here.
  return sha256Of({
    scopeDigest: context.scopeDigest,
    policyDigest: context.policyDigest,
  });
}

function inputValue(input: ArtifactInput): CborValue {
  const s = input.snapshot;
  return {
    workspaceRelativePath: input.workspaceRelativePath,
    snapshot: { fileIdentity: s.fileIdentity, size: s.size, mtimeNs: s.mtimeNs, sha256: s.sha256, stability: s.stability },
  };
}

function deriveArtifactId(e: Omit<ArtifactEnvelope, "artifactId">): string {
  const digest = crypto.createHash("sha256").update(encodeCanonicalCbor({
    schemaVersion: e.schemaVersion,
    workspaceId: e.workspaceId,
    incarnationId: e.incarnationId,
    workspaceViewId: e.workspaceViewId,
    visibilityContextDigest: e.visibilityContextDigest,
    policyDigest: e.policyDigest,
    inputs: e.inputs.map(inputValue),
    transform: { name: e.transform.name, version: e.transform.version },
  })).digest("hex");
  return `art_${digest.slice(0, 32)}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function exactKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

function idOk(id: unknown, kind: "workspace" | "incarnation" | "view"): boolean {
  if (typeof id !== "string") return false;
  try {
    decodeTypedId(id, kind);
    return true;
  } catch {
    return false;
  }
}

function snapshotProblem(s: unknown): string | null {
  if (!isRecord(s) || !exactKeys(s, ["fileIdentity", "size", "mtimeNs", "sha256", "stability"])) return "snapshot shape";
  if (typeof s["fileIdentity"] !== "string" || s["fileIdentity"] === "") return "snapshot fileIdentity";
  if (typeof s["size"] !== "number" || !Number.isSafeInteger(s["size"]) || s["size"] < 0) return "snapshot size";
  if (typeof s["mtimeNs"] !== "string" || !DECIMAL.test(s["mtimeNs"])) return "snapshot mtimeNs";
  if (s["sha256"] !== null && (typeof s["sha256"] !== "string" || !/^[0-9a-f]{64}$/.test(s["sha256"]))) return "snapshot sha256";
  if (s["stability"] !== "stable") return "snapshot not stable";
  return null;
}

function nameVersionProblem(t: unknown): string | null {
  if (!isRecord(t) || !exactKeys(t, ["name", "version"])) return "transform shape";
  if (typeof t["name"] !== "string" || t["name"] === "" || typeof t["version"] !== "string" || t["version"] === "") return "transform value";
  return null;
}

function inputsProblem(inputs: unknown): string | null {
  if (!Array.isArray(inputs) || inputs.length === 0) return "inputs must be a non-empty array";
  let previous: string | null = null;
  for (const input of inputs as unknown[]) {
    if (!isRecord(input) || !exactKeys(input, ["workspaceRelativePath", "snapshot"])) return "input shape";
    const path = input["workspaceRelativePath"];
    if (typeof path !== "string" || checkRootRelativePath(path) !== null) return "input path";
    if (previous !== null && compareUtf8(previous, path) >= 0) return "inputs unsorted or duplicate";
    previous = path;
    const bad = snapshotProblem(input["snapshot"]);
    if (bad !== null) return bad;
  }
  return null;
}

/** Throws RangeError on any invalid input. Inputs are sorted into canonical order. */
export function buildArtifactEnvelope(params: BuildArtifactParams): ArtifactEnvelope {
  const inputs = [...params.inputs].sort((a, b) => compareUtf8(a.workspaceRelativePath, b.workspaceRelativePath));
  const body: Omit<ArtifactEnvelope, "artifactId"> = {
    schemaVersion: 1,
    workspaceId: params.workspaceId,
    incarnationId: params.incarnationId,
    workspaceViewId: params.workspaceViewId,
    visibilityContextDigest: contextDigest(params.visibilityContext),
    policyDigest: params.visibilityContext.policyDigest,
    inputs: inputs.map((i) => ({ workspaceRelativePath: i.workspaceRelativePath, snapshot: { ...i.snapshot } })),
    transform: { name: params.transform.name, version: params.transform.version },
  };
  const envelope: ArtifactEnvelope = { ...body, artifactId: deriveArtifactId(body) };
  const result = parseArtifactEnvelope(envelope);
  if (!result.ok) throw new RangeError(`Invalid artifact envelope: ${result.reason}`);
  return envelope;
}

/** Strict: unknown fields, malformed IDs, bad paths, unstable snapshots and a mismatched artifactId are refused. */
export function parseArtifactEnvelope(value: unknown): ParseArtifactResult {
  const no = (reason: string): ParseArtifactResult => ({ ok: false, reason });
  if (!isRecord(value) || !exactKeys(value, [
    "schemaVersion", "artifactId", "workspaceId", "incarnationId", "workspaceViewId",
    "visibilityContextDigest", "policyDigest", "inputs", "transform",
  ])) return no("envelope shape");
  if (value["schemaVersion"] !== 1) return no("schemaVersion");
  if (!idOk(value["workspaceId"], "workspace")) return no("workspaceId");
  if (!idOk(value["incarnationId"], "incarnation")) return no("incarnationId");
  if (!idOk(value["workspaceViewId"], "view")) return no("workspaceViewId");
  const vcd = value["visibilityContextDigest"];
  const pd = value["policyDigest"];
  if (typeof vcd !== "string" || !DIGEST.test(vcd)) return no("visibilityContextDigest");
  if (typeof pd !== "string" || !DIGEST.test(pd)) return no("policyDigest");
  const inputsBad = inputsProblem(value["inputs"]);
  if (inputsBad !== null) return no(inputsBad);
  const transformBad = nameVersionProblem(value["transform"]);
  if (transformBad !== null) return no(transformBad);
  const artifactId = value["artifactId"];
  if (typeof artifactId !== "string" || !ARTIFACT_ID.test(artifactId)) return no("artifactId");
  const envelope = value as unknown as ArtifactEnvelope;
  if (deriveArtifactId({ ...envelope }) !== artifactId) return no("artifactId does not match contents");
  return { ok: true, envelope };
}

/** Any mismatch is a miss, never a filter. Checks run in a fixed order. */
export function checkArtifactAttach(envelope: ArtifactEnvelope, expected: ExpectedArtifactContext): AttachResult {
  if (envelope.workspaceId !== expected.workspaceId) return { ok: false, reason: "workspace-mismatch" };
  if (envelope.incarnationId !== expected.incarnationId) return { ok: false, reason: "incarnation-mismatch" };
  if (envelope.workspaceViewId !== expected.workspaceViewId) return { ok: false, reason: "view-mismatch" };
  if (envelope.policyDigest !== expected.visibilityContext.policyDigest) return { ok: false, reason: "policy-mismatch" };
  if (envelope.visibilityContextDigest !== contextDigest(expected.visibilityContext)) return { ok: false, reason: "visibility-mismatch" };
  if (envelope.transform.name !== expected.transform.name || envelope.transform.version !== expected.transform.version) {
    return { ok: false, reason: "transform-mismatch" };
  }
  return { ok: true };
}
