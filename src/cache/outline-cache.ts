// Outline cache (G4.4).
//
// Reuses a stored single-file outline only when the caller's current authorization is still
// valid and the file snapshot the caller observed now is the snapshot the outline was derived
// from. The snapshot is part of the artifact ID, so a changed or replaced file addresses a
// different slot. Workspace and visibility context come from the live grant, never from the
// caller; authorization is read before the store is touched and again after every await, so a
// grant revoked mid-read learns nothing about store state. A record that exists under the key
// but cannot be trusted is reported as quarantined, never served and never regenerated around.
// See docs/design/SURFACE_g4-4-outline-cache.md.

import * as crypto from "node:crypto";
import { scopeAuthorizes } from "../contracts/workspace-scope-algebra.js";
import { encodeCanonicalCbor } from "../echo/canonical-cbor.js";
import type { VisibilityContext, WorkspaceViewRegistry } from "../daemon/workspace-views.js";
import { RecordQuarantinedError } from "../mcp/record-store.js";
import {
  buildArtifactEnvelope,
  checkArtifactAttach,
  parseArtifactEnvelope,
  type ArtifactEnvelope,
  type ArtifactInput,
  type ExpectedArtifactContext,
} from "./artifact-envelope.js";
import type { RetainedCache } from "./cache-retention.js";
import { copyJson } from "./capability-epoch.js";
import type { JsonData } from "./incarnation-cache.js";

export type OutlineCacheRefusal = "unknown" | "expired" | "revoked" | "not-granted" | "invalid-request";

/** Plain-data outline entry: named fields only, every field always present. */
export interface CachedOutlineNode {
  readonly kind: string;
  readonly name: string;
  readonly exported: boolean;
  readonly signature: string | null;
  readonly children: readonly CachedOutlineNode[];
}

export interface CachedJumpNode {
  readonly symbol: string;
  readonly kind: string;
  readonly start: number;
  readonly end: number;
}

export interface CachedOutline {
  readonly outline: readonly CachedOutlineNode[];
  readonly jumpTable: readonly CachedJumpNode[];
  readonly partial: boolean;
}

export interface OutlineParser {
  readonly name: string;
  readonly version: string;
}

export type OutlineGetResult =
  | ({ readonly ok: true; readonly status: "hit"; readonly artifactId: string; readonly parser: OutlineParser } & CachedOutline)
  | { readonly ok: true; readonly status: "miss"; readonly reason: string }
  | { readonly ok: true; readonly status: "quarantined" }
  | { readonly ok: false; readonly reason: OutlineCacheRefusal };

export type OutlinePutResult =
  | { readonly ok: true; readonly status: "created" | "exists" | "quarantined" }
  | { readonly ok: true; readonly status: "refused"; readonly reason: string }
  | { readonly ok: false; readonly reason: OutlineCacheRefusal };

export interface OutlineCache {
  get(credential: string, viewId: string, request: unknown): Promise<OutlineGetResult>;
  put(credential: string, viewId: string, request: unknown, outline: unknown): Promise<OutlinePutResult>;
}

export interface OutlineCacheOptions {
  readonly cache: RetainedCache;
  readonly views: WorkspaceViewRegistry;
}

/** What the artifact ID is derived from; tests use it to locate a stored record. */
export interface OutlineIdentity {
  readonly workspaceId: string;
  readonly workspaceViewId: string;
  readonly visibilityContext: VisibilityContext;
  readonly incarnationId: string;
  readonly input: unknown;
  readonly parser: unknown;
}

export const OUTLINE_TRANSFORM_NAME = "file-outline";

const REQUEST_KEYS = ["incarnationId", "input", "parser"];
const PAYLOAD_KEYS = ["parser", "outline", "jumpTable", "partial"];
const ARTIFACT_ID = /^art_[0-9a-f]{32}$/;

type Plain = Record<string, unknown>;

interface Live {
  readonly workspaceId: string;
  readonly visibilityContext: VisibilityContext;
}

interface Request {
  readonly incarnationId: string;
  readonly input: ArtifactInput;
  readonly parser: OutlineParser;
}

function refusal(reason: OutlineCacheRefusal): { readonly ok: false; readonly reason: OutlineCacheRefusal } {
  return { ok: false, reason };
}

function plainObject(value: unknown): Plain | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Plain) : null;
}

function exact(value: unknown, keys: readonly string[]): Plain | null {
  const r = plainObject(value);
  if (r === null) return null;
  const own = Object.keys(r);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(r, k)) ? r : null;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function copyOrNull(value: unknown): JsonData | null {
  try {
    return copyJson(value);
  } catch {
    return null;
  }
}

function parserOf(value: unknown): OutlineParser | null {
  const p = exact(value, ["name", "version"]);
  if (p === null || !nonEmptyString(p["name"]) || !nonEmptyString(p["version"])) return null;
  return { name: p["name"], version: p["version"] };
}

function transformOf(parser: OutlineParser): { readonly name: string; readonly version: string } {
  const digest = crypto.createHash("sha256").update(encodeCanonicalCbor({ name: parser.name, version: parser.version })).digest("hex");
  return { name: OUTLINE_TRANSFORM_NAME, version: `sha256:${digest}` };
}

/** One deep copy of the caller's request as plain data; null when it is not exactly the request shape. */
function copyRequest(raw: unknown): Request | null {
  const r = exact(copyOrNull(raw), REQUEST_KEYS);
  if (r === null) return null;
  const parser = parserOf(r["parser"]);
  const input = exact(r["input"], ["workspaceRelativePath", "snapshot"]);
  const snapshot = input === null ? null : exact(input["snapshot"], ["fileIdentity", "size", "mtimeNs", "sha256", "stability"]);
  if (typeof r["incarnationId"] !== "string" || parser === null || input === null || snapshot === null) return null;
  // Size and mtime alone can repeat across a replacement, so only a known content digest is cacheable.
  if (typeof snapshot["sha256"] !== "string") return null;
  return { incarnationId: r["incarnationId"], input: input as unknown as ArtifactInput, parser };
}

function nodeOf(value: unknown): CachedOutlineNode | null {
  const n = exact(value, ["kind", "name", "exported", "signature", "children"]);
  if (n === null || typeof n["kind"] !== "string" || typeof n["name"] !== "string" || typeof n["exported"] !== "boolean") return null;
  if (!(n["signature"] === null || typeof n["signature"] === "string") || !Array.isArray(n["children"])) return null;
  const children: CachedOutlineNode[] = [];
  for (const child of n["children"] as unknown[]) {
    const c = nodeOf(child);
    if (c === null) return null;
    children.push(c);
  }
  return { kind: n["kind"], name: n["name"], exported: n["exported"], signature: n["signature"], children };
}

function jumpOf(value: unknown): CachedJumpNode | null {
  const j = exact(value, ["symbol", "kind", "start", "end"]);
  if (j === null || typeof j["symbol"] !== "string" || typeof j["kind"] !== "string") return null;
  if (typeof j["start"] !== "number" || typeof j["end"] !== "number") return null;
  return { symbol: j["symbol"], kind: j["kind"], start: j["start"], end: j["end"] };
}

function listOf<T>(value: unknown, one: (v: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const item of value as unknown[]) {
    const v = one(item);
    if (v === null) return null;
    out.push(v);
  }
  return out;
}

/** Validates already-copied data and returns fresh plain data, or null. */
function outlineOf(value: unknown): CachedOutline | null {
  const o = exact(value, ["outline", "jumpTable", "partial"]);
  if (o === null || typeof o["partial"] !== "boolean") return null;
  const outline = listOf(o["outline"], nodeOf);
  const jumpTable = listOf(o["jumpTable"], jumpOf);
  return outline === null || jumpTable === null ? null : { outline, jumpTable, partial: o["partial"] };
}

function live(views: WorkspaceViewRegistry, credential: string, viewId: string, filePath: string): { readonly ok: true; readonly live: Live } | { readonly ok: false; readonly reason: OutlineCacheRefusal } {
  const described = views.describe(credential, viewId);
  if (!described.ok) return refusal(described.reason);
  const scope = views.scopeOf(credential, viewId);
  // The view must provably contain the file, or its cache never answers for it.
  if (!scope.ok || !scopeAuthorizes(scope.scope, { root: `${filePath}/`, include: ["**"], exclude: [] })) return refusal("not-granted");
  const v = described.visibilityContext;
  return {
    ok: true,
    live: {
      workspaceId: described.workspaceId,
      visibilityContext: { grantId: v.grantId, grantEpoch: v.grantEpoch, scopeDigest: v.scopeDigest, policyDigest: v.policyDigest },
    },
  };
}

function sameLive(a: Live, b: Live): boolean {
  const x = a.visibilityContext;
  const y = b.visibilityContext;
  return a.workspaceId === b.workspaceId && x.grantId === y.grantId && x.grantEpoch === y.grantEpoch
    && x.scopeDigest === y.scopeDigest && x.policyDigest === y.policyDigest;
}

/** Re-reads the grant; any change, or any refusal, replaces the outcome with the authorization refusal alone. */
function stillAuthorized(views: WorkspaceViewRegistry, credential: string, viewId: string, request: Request, first: Live): OutlineCacheRefusal | undefined {
  const second = live(views, credential, viewId, request.input.workspaceRelativePath);
  if (!second.ok) return second.reason;
  return sameLive(first, second.live) ? undefined : "not-granted";
}

function contextOf(request: Request, viewId: string, l: Live): ExpectedArtifactContext {
  return {
    workspaceId: l.workspaceId,
    incarnationId: request.incarnationId,
    workspaceViewId: viewId,
    visibilityContext: l.visibilityContext,
    transform: transformOf(request.parser),
  };
}

/** Throws RangeError on any invalid input; the envelope parser owns path and snapshot validation. */
function envelopeOf(request: Request, context: ExpectedArtifactContext): ArtifactEnvelope {
  return buildArtifactEnvelope({
    workspaceId: context.workspaceId,
    incarnationId: context.incarnationId,
    workspaceViewId: context.workspaceViewId,
    visibilityContext: context.visibilityContext,
    inputs: [request.input],
    transform: context.transform,
  });
}

/** The artifact ID for an identity. Throws RangeError on any invalid input. */
export function outlineArtifactId(identity: OutlineIdentity): string {
  const request = copyRequest({ incarnationId: identity.incarnationId, input: identity.input, parser: identity.parser });
  if (request === null) throw new RangeError("Invalid outline identity");
  return envelopeOf(request, contextOf(request, identity.workspaceViewId, { workspaceId: identity.workspaceId, visibilityContext: identity.visibilityContext })).artifactId;
}

/** A stored record must describe exactly the slot it was read from: key, envelope, inputs and transform agree. */
function parseStored(stored: { readonly envelope: unknown; readonly payload: unknown }, artifactId: string, context: ExpectedArtifactContext): { readonly parser: OutlineParser } & CachedOutline | null {
  const copy = exact(copyOrNull(stored), ["envelope", "payload"]);
  if (copy === null) return null;
  const envelope = parseArtifactEnvelope(copy["envelope"]);
  if (!envelope.ok || envelope.envelope.artifactId !== artifactId) return null;
  const payload = exact(copy["payload"], PAYLOAD_KEYS);
  if (payload === null) return null;
  const parser = parserOf(payload["parser"]);
  const outline = outlineOf({ outline: payload["outline"], jumpTable: payload["jumpTable"], partial: payload["partial"] });
  if (parser === null || outline === null) return null;
  const t = transformOf(parser);
  if (envelope.envelope.transform.name !== t.name || envelope.envelope.transform.version !== t.version) return null;
  if (!checkArtifactAttach(envelope.envelope, { ...context, transform: t }).ok) return null;
  return { parser, ...outline };
}

export function createOutlineCache(options: OutlineCacheOptions): OutlineCache {
  const { cache, views } = options;

  return {
    async get(credential, viewId, rawRequest) {
      if (typeof credential !== "string" || typeof viewId !== "string") return refusal("invalid-request");
      const request = copyRequest(rawRequest);
      if (request === null) return refusal("invalid-request");
      const first = live(views, credential, viewId, request.input.workspaceRelativePath);
      if (!first.ok) return first;
      const context = contextOf(request, viewId, first.live);
      let artifactId: string;
      try {
        artifactId = envelopeOf(request, context).artifactId;
      } catch (error: unknown) {
        if (error instanceof RangeError) return refusal("invalid-request");
        throw error;
      }
      let got: Awaited<ReturnType<typeof cache.get>>;
      try {
        got = await cache.get(context, "outlines", artifactId);
      } catch (error: unknown) {
        // A revoked caller gets the authorization refusal, never the store's error.
        const changed = stillAuthorized(views, credential, viewId, request, first.live);
        if (changed !== undefined) return refusal(changed);
        throw error;
      }
      let outcome: OutlineGetResult;
      if (got.status === "hit") {
        const parsed = ARTIFACT_ID.test(artifactId) ? parseStored({ envelope: got.envelope, payload: got.payload }, artifactId, context) : null;
        outcome = parsed === null ? { ok: true, status: "quarantined" } : { ok: true, status: "hit", artifactId, ...parsed };
      } else if (got.status === "quarantined") {
        outcome = { ok: true, status: "quarantined" };
      } else {
        outcome = { ok: true, status: "miss", reason: got.reason };
      }
      // Every outcome, refusals included, reveals store state: re-check the live grant first.
      const changed = stillAuthorized(views, credential, viewId, request, first.live);
      return changed === undefined ? outcome : refusal(changed);
    },

    async put(credential, viewId, rawRequest, rawOutline) {
      if (typeof credential !== "string" || typeof viewId !== "string") return refusal("invalid-request");
      const request = copyRequest(rawRequest);
      if (request === null) return refusal("invalid-request");
      const outline = outlineOf(copyOrNull(rawOutline));
      if (outline === null) return refusal("invalid-request");
      const first = live(views, credential, viewId, request.input.workspaceRelativePath);
      if (!first.ok) return first;
      const context = contextOf(request, viewId, first.live);
      let envelope: ArtifactEnvelope;
      try {
        envelope = envelopeOf(request, context);
      } catch (error: unknown) {
        if (error instanceof RangeError) return refusal("invalid-request");
        throw error;
      }
      const payload = copyJson({ parser: { name: request.parser.name, version: request.parser.version }, ...outline });
      let outcome: OutlinePutResult;
      try {
        const put = await cache.put(context, "outlines", envelope, payload);
        if (put.status === "created" || put.status === "exists") outcome = { ok: true, status: put.status };
        else if (put.status === "quarantined") outcome = { ok: true, status: "quarantined" };
        else outcome = { ok: true, status: "refused", reason: put.reason };
      } catch (error: unknown) {
        if (!(error instanceof RecordQuarantinedError)) {
          const changed = stillAuthorized(views, credential, viewId, request, first.live);
          if (changed !== undefined) return refusal(changed);
          throw error;
        }
        outcome = { ok: true, status: "quarantined" };
      }
      const changed = stillAuthorized(views, credential, viewId, request, first.live);
      return changed === undefined ? outcome : refusal(changed);
    },
  };
}

function strictExact(value: unknown, keys: readonly string[], where: string): Plain {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${where} must be an object`);
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`${where} must be a plain object`);
  const own = Object.keys(value);
  for (const key of own) if (!keys.includes(key)) throw new TypeError(`Unknown field ${key} in ${where}`);
  for (const key of keys) if (!own.includes(key)) throw new TypeError(`Missing field ${key} in ${where}`);
  return value as Plain;
}

function nonEmpty(v: unknown, where: string): void {
  if (!nonEmptyString(v)) throw new TypeError(`${where} must be a non-empty string`);
}

/** Throws on an unknown, inherited or non-string-ID field; a closed-shape check for every cache result. */
export function assertOutlineCacheShape(value: unknown): void {
  if (typeof value !== "object" || value === null) throw new TypeError("result must be an object");
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("result must be a plain object");
  const ok = (value as Plain)["ok"];
  if (ok === false) {
    nonEmpty(strictExact(value, ["ok", "reason"], "result")["reason"], "reason");
    return;
  }
  if (ok !== true) throw new TypeError("ok must be true or false");
  const status = (value as Plain)["status"];
  if (status === "hit") {
    const r = strictExact(value, ["ok", "status", "artifactId", "parser", "outline", "jumpTable", "partial"], "result");
    if (typeof r["artifactId"] !== "string" || !ARTIFACT_ID.test(r["artifactId"])) throw new TypeError("artifactId must be an artifact ID");
    const p = strictExact(r["parser"], ["name", "version"], "parser");
    nonEmpty(p["name"], "parser.name");
    nonEmpty(p["version"], "parser.version");
    if (outlineOf({ outline: r["outline"], jumpTable: r["jumpTable"], partial: r["partial"] }) === null) throw new TypeError("outline invalid");
    assertPlainTree(r["outline"]);
    assertPlainTree(r["jumpTable"]);
    return;
  }
  if (status === "miss" || status === "refused") {
    nonEmpty(strictExact(value, ["ok", "status", "reason"], "result")["reason"], "reason");
    return;
  }
  if (status === "quarantined" || status === "created" || status === "exists") {
    strictExact(value, ["ok", "status"], "result");
    return;
  }
  throw new TypeError("Unknown result status");
}

/** Rejects inherited prototypes anywhere beneath a result, which the structural check alone allows. */
function assertPlainTree(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value as unknown[]) assertPlainTree(item);
    return;
  }
  if (typeof value === "object" && value !== null) {
    if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("nested value must be a plain object");
    for (const item of Object.values(value)) assertPlainTree(item);
  }
}
