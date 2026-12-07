// Projection cache (G11.5).
//
// Reuses a stored document projection only when the caller's current authorization is still
// valid and every input of the projection still matches. The workspace and visibility context
// come from the live grant, never from the caller; authorization is read before the store is
// touched and again after every await, so a grant revoked mid-read learns nothing about store
// state. A record that exists under the key but cannot be trusted is reported as quarantined,
// never served and never regenerated around. See docs/design/SURFACE_g11-5-projection-cache.md.

import { parsePageProvenance, type PageProvenance } from "../adapters/pdf-page-provenance.js";
import type { WorkspaceViewRegistry, VisibilityContext } from "../daemon/workspace-views.js";
import { RecordQuarantinedError } from "../mcp/record-store.js";
import type { RetainedCache } from "./cache-retention.js";
import { copyJson } from "./capability-epoch.js";
import {
  buildProjectionEnvelope,
  checkProjectionAttach,
  parseStoredProjection,
  projectionCacheContext,
  toStoredProjection,
  type ProjectionConverter,
  type ProjectionExpectation,
} from "./projection-envelope.js";

export type ProjectionCacheRefusal = "unknown" | "expired" | "revoked" | "not-granted" | "invalid-request";

type Projected = Extract<PageProvenance, { outcome: "projected" }>;

export type ProjectionGetResult =
  | { readonly ok: true; readonly status: "hit"; readonly artifactId: string; readonly converter: ProjectionConverter; readonly provenance: Projected }
  | { readonly ok: true; readonly status: "miss"; readonly reason: string }
  | { readonly ok: true; readonly status: "quarantined" }
  | { readonly ok: false; readonly reason: ProjectionCacheRefusal };

export type ProjectionPutResult =
  | { readonly ok: true; readonly status: "created" | "exists" | "quarantined" }
  | { readonly ok: true; readonly status: "refused"; readonly reason: string }
  | { readonly ok: false; readonly reason: ProjectionCacheRefusal };

export interface ProjectionCache {
  get(credential: string, viewId: string, request: unknown): Promise<ProjectionGetResult>;
  put(credential: string, viewId: string, request: unknown, provenance: unknown): Promise<ProjectionPutResult>;
}

export interface ProjectionCacheOptions {
  readonly cache: RetainedCache;
  readonly views: WorkspaceViewRegistry;
}

const REQUEST_KEYS = ["incarnationId", "input", "converter", "options"];
const ARTIFACT_ID = /^art_[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;

type Plain = Record<string, unknown>;

interface Live {
  readonly workspaceId: string;
  readonly visibilityContext: VisibilityContext;
}

function refusal(reason: ProjectionCacheRefusal): { readonly ok: false; readonly reason: ProjectionCacheRefusal } {
  return { ok: false, reason };
}

function plainObject(value: unknown): Plain | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Plain) : null;
}

/** One deep copy of the caller's request as plain data; null when it is not exactly the request shape. */
function copyRequest(request: unknown): { readonly incarnationId: string; readonly input: unknown; readonly converter: unknown; readonly options: unknown } | null {
  let copy: unknown;
  try {
    copy = copyJson(request);
  } catch {
    return null;
  }
  const r = plainObject(copy);
  if (r === null) return null;
  const own = Object.keys(r);
  if (own.length !== REQUEST_KEYS.length || !REQUEST_KEYS.every((k) => Object.hasOwn(r, k))) return null;
  const incarnationId = r["incarnationId"];
  if (typeof incarnationId !== "string") return null;
  return { incarnationId, input: r["input"], converter: r["converter"], options: r["options"] };
}

function live(views: WorkspaceViewRegistry, credential: string, viewId: string): { readonly ok: true; readonly live: Live } | { readonly ok: false; readonly reason: ProjectionCacheRefusal } {
  const described = views.describe(credential, viewId);
  if (!described.ok) return refusal(described.reason);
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
function stillAuthorized(views: WorkspaceViewRegistry, credential: string, viewId: string, first: Live): ProjectionCacheRefusal | undefined {
  const second = live(views, credential, viewId);
  if (!second.ok) return second.reason;
  return sameLive(first, second.live) ? undefined : "not-granted";
}

function expectationOf(request: NonNullable<ReturnType<typeof copyRequest>>, viewId: string, l: Live): ProjectionExpectation {
  return {
    workspaceId: l.workspaceId,
    incarnationId: request.incarnationId,
    workspaceViewId: viewId,
    visibilityContext: l.visibilityContext,
    input: request.input as ProjectionExpectation["input"],
    converter: request.converter as ProjectionExpectation["converter"],
    options: request.options as ProjectionExpectation["options"],
  };
}

export function createProjectionCache(options: ProjectionCacheOptions): ProjectionCache {
  const { cache, views } = options;

  return {
    async get(credential, viewId, rawRequest) {
      if (typeof credential !== "string" || typeof viewId !== "string") return refusal("invalid-request");
      const request = copyRequest(rawRequest);
      if (request === null) return refusal("invalid-request");
      const first = live(views, credential, viewId);
      if (!first.ok) return first;
      let expectation: ProjectionExpectation;
      let artifactId: string;
      try {
        expectation = expectationOf(request, viewId, first.live);
        artifactId = buildProjectionEnvelope(expectation).artifact.artifactId;
      } catch (error: unknown) {
        if (error instanceof RangeError) return refusal("invalid-request");
        throw error;
      }
      let got: Awaited<ReturnType<typeof cache.get>>;
      try {
        got = await cache.get(projectionCacheContext(expectation), "documents", artifactId);
      } catch (error: unknown) {
        // A revoked caller gets the authorization refusal, never the store's error.
        const changed = stillAuthorized(views, credential, viewId, first.live);
        if (changed !== undefined) return refusal(changed);
        throw error;
      }
      let outcome: ProjectionGetResult;
      if (got.status === "hit") {
        const parsed = parseStoredProjection({ envelope: got.envelope, payload: got.payload }, artifactId);
        if (parsed === null) {
          outcome = { ok: true, status: "quarantined" };
        } else {
          const attach = checkProjectionAttach(parsed.envelope, expectation);
          outcome = attach.ok
            ? {
                ok: true,
                status: "hit",
                artifactId,
                converter: { name: parsed.envelope.converter.name, version: parsed.envelope.converter.version, sha256: parsed.envelope.converter.sha256 },
                provenance: parsed.provenance,
              }
            : { ok: true, status: "quarantined" };
        }
      } else if (got.status === "quarantined") {
        outcome = { ok: true, status: "quarantined" };
      } else {
        outcome = { ok: true, status: "miss", reason: got.reason };
      }
      // Every outcome, refusals included, reveals store state: re-check the live grant first.
      const changed = stillAuthorized(views, credential, viewId, first.live);
      return changed === undefined ? outcome : refusal(changed);
    },

    async put(credential, viewId, rawRequest, rawProvenance) {
      if (typeof credential !== "string" || typeof viewId !== "string") return refusal("invalid-request");
      const request = copyRequest(rawRequest);
      if (request === null) return refusal("invalid-request");
      let provenance: PageProvenance | null;
      try {
        provenance = parsePageProvenance(copyJson(rawProvenance));
      } catch {
        return refusal("invalid-request");
      }
      if (provenance?.outcome !== "projected") return refusal("invalid-request");
      const first = live(views, credential, viewId);
      if (!first.ok) return first;
      let expectation: ProjectionExpectation;
      let stored: ReturnType<typeof toStoredProjection>;
      try {
        expectation = expectationOf(request, viewId, first.live);
        stored = toStoredProjection(buildProjectionEnvelope(expectation), provenance);
      } catch (error: unknown) {
        if (error instanceof RangeError) return refusal("invalid-request");
        throw error;
      }
      let outcome: ProjectionPutResult;
      try {
        const put = await cache.put(projectionCacheContext(expectation), "documents", stored.envelope, stored.payload);
        if (put.status === "created" || put.status === "exists") outcome = { ok: true, status: put.status };
        else if (put.status === "quarantined") outcome = { ok: true, status: "quarantined" };
        else outcome = { ok: true, status: "refused", reason: put.reason };
      } catch (error: unknown) {
        if (!(error instanceof RecordQuarantinedError)) {
          const changed = stillAuthorized(views, credential, viewId, first.live);
          if (changed !== undefined) return refusal(changed);
          throw error;
        }
        outcome = { ok: true, status: "quarantined" };
      }
      const changed = stillAuthorized(views, credential, viewId, first.live);
      return changed === undefined ? outcome : refusal(changed);
    },
  };
}

function exactOwn(value: unknown, keys: readonly string[], where: string): Plain {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${where} must be an object`);
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`${where} must be a plain object`);
  const own = Object.keys(value);
  for (const key of own) if (!keys.includes(key)) throw new TypeError(`Unknown field ${key} in ${where}`);
  for (const key of keys) if (!own.includes(key)) throw new TypeError(`Missing field ${key} in ${where}`);
  return value as Plain;
}

function nonEmpty(v: unknown, where: string): void {
  if (typeof v !== "string" || v.length === 0) throw new TypeError(`${where} must be a non-empty string`);
}

/** Throws on an unknown, inherited or non-string-ID field; a closed-shape check for every cache result. */
export function assertProjectionCacheShape(value: unknown): void {
  if (typeof value !== "object" || value === null) throw new TypeError("result must be an object");
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("result must be a plain object");
  const ok = (value as Plain)["ok"];
  if (ok === false) {
    nonEmpty(exactOwn(value, ["ok", "reason"], "result")["reason"], "reason");
    return;
  }
  if (ok !== true) throw new TypeError("ok must be true or false");
  const status = (value as Plain)["status"];
  if (status === "hit") {
    const r = exactOwn(value, ["ok", "status", "artifactId", "converter", "provenance"], "result");
    if (typeof r["artifactId"] !== "string" || !ARTIFACT_ID.test(r["artifactId"])) throw new TypeError("artifactId must be an artifact ID");
    const c = exactOwn(r["converter"], ["name", "version", "sha256"], "converter");
    nonEmpty(c["name"], "converter.name");
    nonEmpty(c["version"], "converter.version");
    if (!(c["sha256"] === null || (typeof c["sha256"] === "string" && SHA256.test(c["sha256"])))) throw new TypeError("converter.sha256 invalid");
    if (parsePageProvenance(r["provenance"])?.outcome !== "projected") throw new TypeError("provenance must be a projected record");
    return;
  }
  if (status === "miss" || status === "refused") {
    nonEmpty(exactOwn(value, ["ok", "status", "reason"], "result")["reason"], "reason");
    return;
  }
  if (status === "quarantined" || status === "created" || status === "exists") {
    exactOwn(value, ["ok", "status"], "result");
    return;
  }
  throw new TypeError("Unknown result status");
}
