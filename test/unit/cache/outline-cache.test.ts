import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { assertOutlineCacheShape, createOutlineCache, outlineArtifactId } from "../../../src/cache/outline-cache.js";


const START = Date.parse("2026-12-06T00:00:00.000Z");
const SHA = "ab".repeat(32);
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1234, mtimeNs: "1700000000123456789", sha256: SHA, stability: "stable" } as const;
const PARSER = { name: "tree-sitter-outline", version: "1.0.0" } as const;
const OUTLINE = {
  outline: [{ kind: "class", name: "A", exported: true, signature: null, children: [{ kind: "method", name: "m", exported: false, signature: "m()", children: [] }] }],
  jumpTable: [{ symbol: "A", kind: "class", start: 1, end: 9 }],
  partial: false,
};

// Tests mutate loosely typed JSON copies to forge stored records.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

describe("outline cache (G4.4)", () => {
  let tmp: string;
  let home: string;
  let onGet: (() => void) | undefined;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g44-")));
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
      input: { workspaceRelativePath: "docs/a.ts", snapshot: { ...SNAPSHOT } },
      parser: { ...PARSER },
      ...over,
    });
    return {
      workspaceId, incarnationId, docsView, wideView, sessions, capabilities, views, docs, wide, request,
      outlines: (cache: RetainedCache = stack()) => createOutlineCache({ cache, views }),
    };
  }

  it("a stored outline is reused by an equal request, including after restart", async () => {
    const w = await world();
    expect(await w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE)).toEqual({ ok: true, status: "created" });
    const got = await w.outlines().get(w.docs.credential, w.docsView, w.request());
    assertOutlineCacheShape(got);
    expect(got).toMatchObject({ ok: true, status: "hit", parser: PARSER, ...OUTLINE });
    expect(await w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE)).toEqual({ ok: true, status: "exists" });
  });

  it.each<[string, () => Record<string, unknown>]>([
    ["file identity (same-path replacement)", () => ({ input: { workspaceRelativePath: "docs/a.ts", snapshot: { ...SNAPSHOT, fileIdentity: "dev1:ino10" } } })],
    ["content digest with equal size and mtime", () => ({ input: { workspaceRelativePath: "docs/a.ts", snapshot: { ...SNAPSHOT, sha256: "cd".repeat(32) } } })],
    ["size", () => ({ input: { workspaceRelativePath: "docs/a.ts", snapshot: { ...SNAPSHOT, size: 1235 } } })],
    ["mtime", () => ({ input: { workspaceRelativePath: "docs/a.ts", snapshot: { ...SNAPSHOT, mtimeNs: "1700000000123456790" } } })],
    ["path", () => ({ input: { workspaceRelativePath: "docs/b.ts", snapshot: { ...SNAPSHOT } } })],
    ["parser version", () => ({ parser: { ...PARSER, version: "1.0.1" } })],
    ["parser name", () => ({ parser: { ...PARSER, name: "other-outline" } })],
    ["incarnation", () => ({ incarnationId: generateTypedId("incarnation") })],
  ])("a changed %s is a miss, never reused", async (_name, over) => {
    const w = await world();
    await w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE);
    const got = await w.outlines().get(w.docs.credential, w.docsView, w.request(over()));
    assertOutlineCacheShape(got);
    expect(got.ok && got.status).toBe("miss");
  });

  it("a docs-only view never hits an outline recorded under a broader view", async () => {
    const w = await world();
    await w.outlines().put(w.wide.credential, w.wideView, w.request(), OUTLINE);
    expect(await w.outlines().get(w.docs.credential, w.docsView, w.request())).toMatchObject({ ok: true, status: "miss" });
    expect(await w.outlines().get(w.wide.credential, w.wideView, w.request())).toMatchObject({ status: "hit" });
  });

  it("a view that does not contain the file can neither store nor read its outline", async () => {
    const w = await world();
    const outside = w.request({ input: { workspaceRelativePath: "src/a.ts", snapshot: { ...SNAPSHOT } } });
    await w.outlines().put(w.wide.credential, w.wideView, outside, OUTLINE);
    expect(await w.outlines().put(w.docs.credential, w.docsView, outside, OUTLINE)).toEqual({ ok: false, reason: "not-granted" });
    expect(await w.outlines().get(w.docs.credential, w.docsView, outside)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("a grant that does not cover the view is refused, and a revoked grant never hits", async () => {
    const w = await world();
    await w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE);
    expect(await w.outlines().get(w.docs.credential, w.wideView, w.request())).toEqual({ ok: false, reason: "not-granted" });
    w.sessions.revoke(w.docs.grantId);
    expect(await w.outlines().get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: false, reason: "revoked" });
  });

  it("a changed host policy digest never hits", async () => {
    const w = await world();
    await w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE);
    w.views.setPolicy({ revision: 2 });
    const got = await w.outlines().get(w.docs.credential, w.docsView, w.request());
    expect(got.ok && got.status).toBe("miss");
  });

  it("a grant revoked mid-read gets only the authorization refusal, for a hit and for a miss", async () => {
    for (const over of [{}, { parser: { ...PARSER, version: "9.9.9" } }]) {
      const w = await world();
      await w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE);
      onGet = () => w.sessions.revoke(w.docs.grantId);
      expect(await w.outlines().get(w.docs.credential, w.docsView, w.request(over))).toEqual({ ok: false, reason: "revoked" });
    }
  });

  it("a grant revoked mid-write gets only the authorization refusal", async () => {
    const w = await world();
    const inner = stack();
    const cache = createOutlineCache({
      views: w.views,
      cache: { get: (...a) => inner.get(...a), put: async (...a) => { const r = await inner.put(...a); w.sessions.revoke(w.docs.grantId); return r; } },
    });
    expect(await cache.put(w.docs.credential, w.docsView, w.request(), OUTLINE)).toEqual({ ok: false, reason: "revoked" });
  });

  it("policy no-store stores nothing and a revoked reader learns nothing", async () => {
    const w = await world("no-store");
    expect(await w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE)).toEqual({ ok: true, status: "refused", reason: "policy-no-store" });
    onGet = () => w.sessions.revoke(w.docs.grantId);
    expect(await w.outlines().get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: false, reason: "revoked" });
  });

  it("a record that does not describe its key is quarantined, not served, and the read does not move it", async () => {
    const w = await world();
    const cache = w.outlines();
    await cache.put(w.docs.credential, w.docsView, w.request(), OUTLINE);
    const d = w.views.describe(w.docs.credential, w.docsView);
    if (!d.ok) throw new Error("describe failed");
    const id = outlineArtifactId({ workspaceId: w.workspaceId, workspaceViewId: w.docsView, visibilityContext: d.visibilityContext, ...w.request() });
    const file = path.join(home, artifactPath(w.workspaceId, w.incarnationId, "outlines", id));
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as Loose;
    stored.data.payload.payload.payload.parser.version = "6.6.6";
    fs.writeFileSync(file, JSON.stringify(stored));
    expect(await cache.get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: true, status: "quarantined" });
  });

  it("a record with an extra payload field is quarantined", async () => {
    const w = await world();
    const cache = w.outlines();
    await cache.put(w.docs.credential, w.docsView, w.request(), OUTLINE);
    const d = w.views.describe(w.docs.credential, w.docsView);
    if (!d.ok) throw new Error("describe failed");
    const id = outlineArtifactId({ workspaceId: w.workspaceId, workspaceViewId: w.docsView, visibilityContext: d.visibilityContext, ...w.request() });
    const file = path.join(home, artifactPath(w.workspaceId, w.incarnationId, "outlines", id));
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as Loose;
    stored.data.payload.payload.payload.extra = 1;
    fs.writeFileSync(file, JSON.stringify(stored));
    expect(await cache.get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: true, status: "quarantined" });
  });

  it("a grant revoked while the store throws gets the authorization refusal, not the store error", async () => {
    const w = await world();
    const boom = new Error("store exploded");
    const cache = createOutlineCache({
      views: w.views,
      cache: { get: () => { w.sessions.revoke(w.docs.grantId); return Promise.reject(boom); }, put: () => { w.sessions.revoke(w.docs.grantId); return Promise.reject(boom); } },
    });
    expect(await cache.get(w.docs.credential, w.docsView, w.request())).toEqual({ ok: false, reason: "revoked" });
    const w2 = await world();
    const cache2 = createOutlineCache({ views: w2.views, cache: { get: () => Promise.reject(boom), put: () => { w2.sessions.revoke(w2.docs.grantId); return Promise.reject(boom); } } });
    expect(await cache2.put(w2.docs.credential, w2.docsView, w2.request(), OUTLINE)).toEqual({ ok: false, reason: "revoked" });
    const w3 = await world();
    const live = createOutlineCache({ views: w3.views, cache: { get: () => Promise.reject(boom), put: () => Promise.reject(boom) } });
    await expect(live.get(w3.docs.credential, w3.docsView, w3.request())).rejects.toBe(boom);
  });

  it("concurrent puts of one outline create it once", async () => {
    const w = await world();
    const results = await Promise.all(Array.from({ length: 4 }, () => w.outlines().put(w.docs.credential, w.docsView, w.request(), OUTLINE)));
    expect(results.filter((r) => r.ok && r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.ok && r.status === "exists")).toHaveLength(3);
  });

  it("refuses malformed requests before any store access, including an own __proto__ key", async () => {
    const w = await world();
    const cache = w.outlines();
    const nullDigest = w.request({ input: { workspaceRelativePath: "docs/a.ts", snapshot: { ...SNAPSHOT, sha256: null } } });
    const bad: unknown[] = [
      { ...w.request(), extra: 1 },
      { ...w.request(), workspaceId: w.workspaceId },
      JSON.parse(`{"__proto__":{"x":1},"incarnationId":"${w.incarnationId}"}`) as unknown,
      null, "x",
      w.request({ parser: { ...PARSER, extra: 1 } }),
      w.request({ parser: { name: "", version: "1" } }),
      nullDigest,
    ];
    for (const request of bad) {
      expect(await cache.get(w.docs.credential, w.docsView, request)).toEqual({ ok: false, reason: "invalid-request" });
    }
    const shared = Object.create(null) as Record<string, unknown>;
    Object.assign(shared, w.request());
    Object.defineProperty(shared, "__proto__", { value: {}, enumerable: true });
    expect(await cache.get(w.docs.credential, w.docsView, shared)).toEqual({ ok: false, reason: "invalid-request" });
    expect(fs.existsSync(path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId, "cache"))).toBe(false);
  });

  it("refuses a malformed outline and reads a request getter at most once", async () => {
    const w = await world();
    const cache = w.outlines();
    for (const outline of [
      { ...OUTLINE, extra: 1 },
      { ...OUTLINE, outline: [{ kind: "x", name: "n", exported: true, signature: null, children: [], extra: 1 }] },
      { ...OUTLINE, jumpTable: [{ symbol: 1, kind: "k", start: 0, end: 1 }] },
      JSON.parse(`{"__proto__":{"x":1},"outline":[],"jumpTable":[],"partial":false}`) as unknown,
      null,
    ]) {
      expect(await cache.put(w.docs.credential, w.docsView, w.request(), outline)).toEqual({ ok: false, reason: "invalid-request" });
    }
    let reads = 0;
    const req = w.request();
    Object.defineProperty(req, "parser", { enumerable: true, get() { reads += 1; return { ...PARSER }; } });
    await cache.get(w.docs.credential, w.docsView, req);
    expect(reads).toBeLessThanOrEqual(1);
  });

  it("results are fresh: mutating a hit changes nothing stored", async () => {
    const w = await world();
    const cache = w.outlines();
    await cache.put(w.docs.credential, w.docsView, w.request(), OUTLINE);
    const first = await cache.get(w.docs.credential, w.docsView, w.request());
    if (!first.ok || first.status !== "hit") throw new Error("expected hit");
    (first.outline as unknown as { name: string }[])[0]!.name = "tampered";
    expect(await cache.get(w.docs.credential, w.docsView, w.request())).toMatchObject({ status: "hit", ...OUTLINE });
  });

  it("the shape check rejects unknown, inherited and non-string-ID fields", () => {
    const hit = { ok: true, status: "hit", artifactId: `art_${"a".repeat(32)}`, parser: { ...PARSER }, ...structuredClone(OUTLINE) };
    expect(() => { assertOutlineCacheShape(hit); }).not.toThrow();
    expect(() => { assertOutlineCacheShape({ ...hit, extra: 1 }); }).toThrow(TypeError);
    expect(() => { assertOutlineCacheShape({ ...hit, artifactId: 7 }); }).toThrow(TypeError);
    expect(() => { assertOutlineCacheShape({ ...hit, outline: [{ kind: "k", name: "n", exported: true, signature: null, children: [], extra: 1 }] }); }).toThrow(TypeError);
    expect(() => { assertOutlineCacheShape(Object.assign(Object.create({ ok: true }) as object, { status: "quarantined" })); }).toThrow(TypeError);
    expect(() => { assertOutlineCacheShape({ ok: true, status: "quarantined", quarantinePath: "/x" }); }).toThrow(TypeError);
    expect(() => { assertOutlineCacheShape({ ok: false, reason: "not-granted", extra: 1 }); }).toThrow(TypeError);
  });
});
