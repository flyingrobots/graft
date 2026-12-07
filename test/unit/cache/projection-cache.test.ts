import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createIncarnationCache } from "../../../src/cache/incarnation-cache.js";
import { createPolicyCache, createWorkspaceCachePolicySource } from "../../../src/cache/cache-policy.js";
import { createEpochCache } from "../../../src/cache/capability-epoch.js";
import { createRetainedCache, type RetainedCache } from "../../../src/cache/cache-retention.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createWorkspaceRecordRegistry } from "../../../src/mcp/workspace-record-registry.js";
import { artifactPath } from "../../../src/cache/incarnation-cache.js";
import { buildProjectionEnvelope } from "../../../src/cache/projection-envelope.js";
import { assertProjectionCacheShape, createProjectionCache } from "../../../src/cache/projection-cache.js";
import { projectPageProvenance } from "../../../src/adapters/pdf-page-provenance.js";
import type { PdfTextResult } from "../../../src/adapters/pdf-text-converter.js";

const attach = vi.hoisted(() => ({ forceMismatch: false }));
vi.mock("../../../src/cache/projection-envelope.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/cache/projection-envelope.js")>();
  return {
    ...actual,
    checkProjectionAttach: (...a: Parameters<typeof actual.checkProjectionAttach>) =>
      attach.forceMismatch ? { ok: false as const, reason: "converter-mismatch" as const } : actual.checkProjectionAttach(...a),
  };
});

const START = Date.parse("2026-12-06T00:00:00.000Z");
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1234, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;
const CONVERTER = { name: "pdftotext", version: "26.12.0", sha256: "ab".repeat(32) } as const;
const OPTIONS = {
  projection: "page-provenance",
  convertedFormat: "text",
  limits: { timeoutMs: 10_000, maxOutputBytes: 1_000_000, maxMemoryBytes: 256_000_000 },
} as const;
const PROSE = "The quick brown fox jumps over the lazy dog near the river bank.";

function provenance(version: string = CONVERTER.version) {
  const text = `${PROSE}\n\f`;
  const result = {
    outcome: "converted", convertedFormat: "text", text, pages: 1, textCoverage: "full", warnings: [],
    artifactSha256: crypto.createHash("sha256").update(text, "utf-8").digest("hex"),
    converter: { ...CONVERTER, version }, guarantees: {},
  } as unknown as PdfTextResult;
  const out = projectPageProvenance(result);
  if (out.outcome !== "projected") throw new Error("not projected");
  return out;
}

// Tests mutate loosely typed JSON copies to forge stored records.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

describe("projection cache (G11.5)", () => {
  let tmp: string;
  let home: string;
  let onGet: (() => void) | undefined;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g115-")));
    home = path.join(tmp, "home");
    onGet = undefined;
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const stack = (): RetainedCache => {
    const inner = createRetainedCache({
      cache: createEpochCache({
        cache: createPolicyCache({ cache: createIncarnationCache({ root: home }), policies: createWorkspaceCachePolicySource({ root: home }) }),
        floors: { root: home },
      }),
      root: home,
      now: () => new Date(START),
    });
    // Deterministic seam: runs while a get is in flight.
    return { put: (...a) => inner.put(...a), get: async (...a) => { const r = await inner.get(...a); onGet?.(); return r; } };
  };

  async function world(policy: "derived-content" | "no-store" = "derived-content") {
    const workspaceId = generateTypedId("workspace");
    const incarnationId = generateTypedId("incarnation");
    const stamp = new Date(START).toISOString();
    await createIncarnationRecords({ root: home }).create({
      schemaVersion: 1, workspaceId, incarnationId, incarnationStatus: "confirmed",
      evidence: { canonicalRoot: "/work/graft" }, createdAt: stamp, updatedAt: stamp,
    });
    await createWorkspaceRecordRegistry({ root: home }).create({
      schemaVersion: 1, workspaceId, displayName: "graft", canonicalRoot: "/work/graft", sanitizedRemotes: [],
      incarnationId, historyBindingIds: [], storage: { registry: "graft-managed", cache: "graft-managed" },
      createdAt: stamp, lastObservedAt: stamp,
      retention: { cachePolicy: policy, workspaceBudgetBytes: 10_000_000, ttlDays: 30 },
    });
    const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
    const capabilities = new ResourceCapabilityStore(sessions);
    const views = new WorkspaceViewRegistry(sessions, capabilities);
    const docsView = views.define(workspaceId, { root: "docs/", include: ["**/*"], exclude: [] });
    const wideView = views.define(workspaceId, { root: "", include: ["**/*"], exclude: [] });
    const grant = (viewId: string) => {
      const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
      capabilities.attach(g.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [viewId] }, actions: ["status"] });
      return g;
    };
    const docs = grant(docsView);
    const wide = grant(wideView);
    const request = (over: Record<string, unknown> = {}) => ({
      incarnationId,
      input: { workspaceRelativePath: "docs/a.pdf", snapshot: { ...SNAPSHOT } },
      converter: { ...CONVERTER },
      options: structuredClone(OPTIONS),
      ...over,
    });
    return {
      workspaceId, incarnationId, docsView, wideView, sessions, capabilities, views, docs, wide, request,
      projection: (cache: RetainedCache = stack()) => createProjectionCache({ cache, views }),
    };
  }

  it("a stored projection is reused by an equal request, including after restart", async () => {
    const w = await world();
    const put = await w.projection().put(w.docs.credential, w.docsView, w.request(), provenance());
    expect(put).toEqual({ ok: true, status: "created" });
    const got = await w.projection().get(w.docs.credential, w.docsView, w.request());
    assertProjectionCacheShape(got);
    expect(got).toMatchObject({ ok: true, status: "hit", converter: CONVERTER, provenance: provenance() });
    expect(await w.projection().put(w.docs.credential, w.docsView, w.request(), provenance())).toEqual({ ok: true, status: "exists" });
  });

  it.each<[string, (id: string) => Record<string, unknown>]>([
    ["source snapshot", () => ({ input: { workspaceRelativePath: "docs/a.pdf", snapshot: { ...SNAPSHOT, size: 1235 } } })],
    ["source path", () => ({ input: { workspaceRelativePath: "docs/b.pdf", snapshot: { ...SNAPSHOT } } })],
    ["converter version", () => ({ converter: { ...CONVERTER, version: "26.12.1" } })],
    ["converter executable hash", () => ({ converter: { ...CONVERTER, sha256: "cd".repeat(32) } })],
    ["options", () => ({ options: { ...OPTIONS, limits: { ...OPTIONS.limits, maxOutputBytes: 5 } } })],
    ["incarnation", () => ({ incarnationId: generateTypedId("incarnation") })],
  ])("a changed %s is a miss, never reused", async (_name, over) => {
    const w = await world();
    await w.projection().put(w.docs.credential, w.docsView, w.request(), provenance());
    const got = await w.projection().get(w.docs.credential, w.docsView, w.request(over(w.incarnationId)));
    assertProjectionCacheShape(got);
    expect(got.ok && got.status).not.toBe("hit");
  });

  it("a docs-only view never hits a projection recorded under a broader view", async () => {
    const w = await world();
    await w.projection().put(w.wide.credential, w.wideView, w.request(), provenance());
    const got = await w.projection().get(w.docs.credential, w.docsView, w.request());
    expect(got).toMatchObject({ ok: true, status: "miss" });
    expect(await w.projection().get(w.wide.credential, w.wideView, w.request())).toMatchObject({ status: "hit" });
  });

  it("a grant that does not cover the view is refused, and a revoked grant never hits", async () => {
    const w = await world();
    await w.projection().put(w.docs.credential, w.docsView, w.request(), provenance());
    expect(await w.projection().get(w.docs.credential, w.wideView, w.request())).toEqual({ ok: false, reason: "not-granted" });
    w.sessions.revoke(w.docs.grantId);
    expect(await w.projection().get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: false, reason: "revoked" });
  });

  it("a grant revoked mid-read gets only the authorization refusal, for a hit and for a miss", async () => {
    for (const over of [{}, { converter: { ...CONVERTER, version: "9.9.9" } }]) {
      const w = await world();
      await w.projection().put(w.docs.credential, w.docsView, w.request(), provenance());
      onGet = () => w.sessions.revoke(w.docs.grantId);
      const got = await w.projection().get(w.docs.credential, w.docsView, w.request(over));
      expect(got).toEqual({ ok: false, reason: "revoked" });
    }
  });

  it("a grant revoked mid-write gets only the authorization refusal", async () => {
    const w = await world();
    const inner = stack();
    const cache = createProjectionCache({
      views: w.views,
      cache: { get: (...a) => inner.get(...a), put: async (...a) => { const r = await inner.put(...a); w.sessions.revoke(w.docs.grantId); return r; } },
    });
    expect(await cache.put(w.docs.credential, w.docsView, w.request(), provenance())).toEqual({ ok: false, reason: "revoked" });
  });

  it("a stale grant epoch cannot read, and a put refuses under policy no-store without revealing state", async () => {
    const w = await world("no-store");
    const put = await w.projection().put(w.docs.credential, w.docsView, w.request(), provenance());
    expect(put).toEqual({ ok: true, status: "refused", reason: "policy-no-store" });
    onGet = () => w.sessions.revoke(w.docs.grantId);
    expect(await w.projection().get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: false, reason: "revoked" });
  });

  it("a record under the key that does not describe it is quarantined, not served or regenerated", async () => {
    const w = await world();
    const cache = w.projection();
    await cache.put(w.docs.credential, w.docsView, w.request(), provenance());
    const ctx = w.views.describe(w.docs.credential, w.docsView);
    if (!ctx.ok) throw new Error("describe failed");
    const id = buildProjectionEnvelope({
      workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView,
      visibilityContext: ctx.visibilityContext,
      input: w.request().input, converter: { ...CONVERTER }, options: structuredClone(OPTIONS),
    }).artifact.artifactId;
    const file = path.join(home, artifactPath(w.workspaceId, w.incarnationId, "documents", id));
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as Loose;
    const inner = stored.data.payload.payload.payload as Loose;
    inner.provenance.converter.version = "0.0.1";
    fs.writeFileSync(file, JSON.stringify(stored));
    const got = await cache.get(w.docs.credential, w.docsView, w.request());
    expect(got).toEqual({ ok: true, status: "quarantined" });
  });

  it("a record that parses under its key but fails the attach re-check is quarantined, not a miss", async () => {
    const w = await world();
    const cache = w.projection();
    await cache.put(w.docs.credential, w.docsView, w.request(), provenance());
    // Content addressing makes a well-formed disagreeing record unforgeable, so the re-check is forced to fail.
    attach.forceMismatch = true;
    const got = await cache.get(w.docs.credential, w.docsView, w.request());
    assertProjectionCacheShape(got);
    attach.forceMismatch = false;
    expect(got).toEqual({ ok: true, status: "quarantined" });
    expect(await cache.get(w.docs.credential, w.docsView, w.request())).toMatchObject({ status: "hit" });
  });

  it("a grant revoked while the store throws gets the authorization refusal, not the store error", async () => {
    const w = await world();
    const boom = new Error("store exploded");
    const cache = createProjectionCache({
      views: w.views,
      cache: {
        get: () => { w.sessions.revoke(w.docs.grantId); return Promise.reject(boom); },
        put: () => { w.sessions.revoke(w.docs.grantId); return Promise.reject(boom); },
      },
    });
    expect(await cache.get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: false, reason: "revoked" });
    const w2 = await world();
    const cache2 = createProjectionCache({
      views: w2.views,
      cache: { get: () => Promise.reject(boom), put: () => { w2.sessions.revoke(w2.docs.grantId); return Promise.reject(boom); } },
    });
    expect(await cache2.put(w2.docs.credential, w2.docsView, w2.request(), provenance())).toEqual({ ok: false, reason: "revoked" });
    const w3 = await world();
    const live = createProjectionCache({ views: w3.views, cache: { get: () => Promise.reject(boom), put: () => Promise.reject(boom) } });
    await expect(live.get(w3.docs.credential, w3.docsView, w3.request())).rejects.toBe(boom);
  });

  it("concurrent puts of one projection create it once", async () => {
    const w = await world();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => w.projection().put(w.docs.credential, w.docsView, w.request(), provenance())),
    );
    expect(results.filter((r) => r.ok && r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.ok && r.status === "exists")).toHaveLength(3);
  });

  it("refuses malformed requests before any store access, including an own __proto__ key", async () => {
    const w = await world();
    const cache = w.projection();
    const bad: unknown[] = [
      { ...w.request(), extra: 1 },
      { ...w.request(), workspaceId: w.workspaceId },
      JSON.parse(`{"__proto__":{"x":1},"incarnationId":"${w.incarnationId}"}`) as unknown,
      null,
      "x",
      w.request({ converter: { ...CONVERTER, name: "other" } }),
    ];
    for (const request of bad) {
      expect(await cache.get(w.docs.credential, w.docsView, request)).toEqual({ ok: false, reason: "invalid-request" });
    }
    const shared = Object.create(null) as Record<string, unknown>;
    Object.assign(shared, w.request());
    Object.defineProperty(shared, "__proto__", { value: {}, enumerable: true });
    expect(await cache.get(w.docs.credential, w.docsView, shared)).toEqual({ ok: false, reason: "invalid-request" });
    expect(fs.existsSync(home) ? fs.readdirSync(path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId)).includes("cache") : false).toBe(false);
  });

  it("only projected provenance is storable and a getter on the request is read at most once", async () => {
    const w = await world();
    const cache = w.projection();
    const notProjected = { kind: "page-provenance", schemaVersion: 1, outcome: "refused", reason: "x" };
    expect(await cache.put(w.docs.credential, w.docsView, w.request(), notProjected)).toEqual({ ok: false, reason: "invalid-request" });
    let reads = 0;
    const req = w.request();
    Object.defineProperty(req, "options", { enumerable: true, get() { reads += 1; return structuredClone(OPTIONS); } });
    await cache.get(w.docs.credential, w.docsView, req);
    expect(reads).toBeLessThanOrEqual(1);
  });

  it("results are fresh: mutating a hit changes nothing stored", async () => {
    const w = await world();
    const cache = w.projection();
    await cache.put(w.docs.credential, w.docsView, w.request(), provenance());
    const first = await cache.get(w.docs.credential, w.docsView, w.request());
    if (!first.ok || first.status !== "hit") throw new Error("expected hit");
    (first.provenance.warnings as string[]).push("tampered");
    const second = await cache.get(w.docs.credential, w.docsView, w.request());
    expect(second).toMatchObject({ status: "hit", provenance: provenance() });
  });

  it("the shape check rejects unknown, inherited and non-string-ID fields", () => {
    const hit = { ok: true, status: "hit", artifactId: `art_${"a".repeat(32)}`, converter: { ...CONVERTER }, provenance: provenance() };
    expect(() => { assertProjectionCacheShape(hit); }).not.toThrow();
    expect(() => { assertProjectionCacheShape({ ...hit, extra: 1 }); }).toThrow(TypeError);
    expect(() => { assertProjectionCacheShape({ ...hit, artifactId: 7 }); }).toThrow(TypeError);
    expect(() => { assertProjectionCacheShape(Object.assign(Object.create({ ok: true }) as object, { status: "quarantined" })); }).toThrow(TypeError);
    expect(() => { assertProjectionCacheShape({ ok: true, status: "quarantined", quarantinePath: "/x" }); }).toThrow(TypeError);
    expect(() => { assertProjectionCacheShape({ ok: false, reason: "not-granted", extra: 1 }); }).toThrow(TypeError);
  });
});
