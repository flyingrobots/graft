import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, type VisibilityContext } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import {
  buildArtifactEnvelope,
  type ArtifactEnvelope,
  type ExpectedArtifactContext,
} from "../../../src/cache/artifact-envelope.js";
import { createIncarnationCache, type IncarnationCache } from "../../../src/cache/incarnation-cache.js";
import {
  createPolicyCache,
  createWorkspaceCachePolicySource,
  readRetentionCachePolicy,
  type CachePolicySource,
} from "../../../src/cache/cache-policy.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createExclusionPolicy } from "../../../src/mcp/exclusion-policy.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { createWorkspaceRecordRegistry, type WorkspaceMetadata } from "../../../src/mcp/workspace-record-registry.js";

const NOW = "2026-12-06T00:00:00.000Z";
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1234, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;

function metadata(workspaceId: string, incarnationId: string, cachePolicy: unknown): WorkspaceMetadata {
  return {
    schemaVersion: 1, workspaceId, displayName: "graft", canonicalRoot: "/work/graft", sanitizedRemotes: [],
    incarnationId, historyBindingIds: [], storage: { registry: "graft-managed", cache: "graft-managed" },
    createdAt: NOW, lastObservedAt: NOW,
    retention: { cachePolicy: cachePolicy as string, workspaceBudgetBytes: 1024, ttlDays: 30 },
  };
}

function contexts(workspaceId: string) {
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const docsView = views.define(workspaceId, { root: "docs/", include: ["**/*"], exclude: [] });
  const srcView = views.define(workspaceId, { root: "", include: ["**/*"], exclude: [] });
  const open = (viewId: string): VisibilityContext => {
    const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
    capabilities.attach(g.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [viewId] }, actions: ["status"] });
    const r = views.open(g.credential, viewId);
    if (!r.ok) throw new Error("open failed");
    return r.visibilityContext;
  };
  return { docsView, srcView, docsContext: open(docsView), srcContext: open(srcView) };
}

function expected(workspaceId: string, incarnationId: string, viewId: string, visibilityContext: VisibilityContext): ExpectedArtifactContext {
  return { workspaceId, incarnationId, workspaceViewId: viewId, visibilityContext, transform: TRANSFORM };
}

function envelopeFor(ctx: ExpectedArtifactContext, file = "docs/a.md"): ArtifactEnvelope {
  return buildArtifactEnvelope({
    workspaceId: ctx.workspaceId, incarnationId: ctx.incarnationId, workspaceViewId: ctx.workspaceViewId,
    visibilityContext: ctx.visibilityContext, inputs: [{ workspaceRelativePath: file, snapshot: SNAPSHOT }], transform: ctx.transform,
  });
}

describe("cache policy backend", () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g43-")));
    home = path.join(tmp, "home");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** A confirmed workspace whose metadata carries `cachePolicy` (or none when undefined is registered=false). */
  async function workspace(cachePolicy: unknown, register = true) {
    const workspaceId = generateTypedId("workspace");
    const incarnationId = generateTypedId("incarnation");
    await createIncarnationRecords({ root: home }).create({
      schemaVersion: 1, workspaceId, incarnationId, incarnationStatus: "confirmed",
      evidence: { canonicalRoot: "/work/graft" }, createdAt: NOW, updatedAt: NOW,
    });
    if (register) await createWorkspaceRecordRegistry({ root: home }).create(metadata(workspaceId, incarnationId, cachePolicy));
    const c = contexts(workspaceId);
    return { workspaceId, incarnationId, ...c, docs: expected(workspaceId, incarnationId, c.docsView, c.docsContext), src: expected(workspaceId, incarnationId, c.srcView, c.srcContext) };
  }

  async function setPolicy(workspaceId: string, incarnationId: string, cachePolicy: unknown) {
    const store = createRecordStore({ root: home });
    const rel = `workspaces/${workspaceId}/metadata.json`;
    const guard = (v: unknown): v is unknown => v !== undefined;
    const current = await store.read(rel, guard);
    if (current.status !== "ok") throw new Error("metadata missing");
    await store.write(rel, metadata(workspaceId, incarnationId, cachePolicy), { expectedGeneration: current.generation });
  }

  const policyCache = (inner: IncarnationCache = createIncarnationCache({ root: home })) =>
    createPolicyCache({ cache: inner, policies: createWorkspaceCachePolicySource({ root: home }) });

  function cacheDir(w: { workspaceId: string; incarnationId: string }): string {
    return path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId, "cache");
  }

  it("stores and serves derived content under derived-content, and survives a restart", async () => {
    const w = await workspace("derived-content");
    const env = envelopeFor(w.docs);
    expect(await policyCache().put(w.docs, "outlines", env, { symbols: ["a"] })).toEqual({ status: "created" });
    expect(await policyCache().get(w.docs, "outlines", env.artifactId)).toEqual({ status: "hit", envelope: env, payload: { symbols: ["a"] } });
  });

  it.each([
    ["no-store", "policy-no-store"],
    ["metadata-only", "policy-metadata-only"],
  ] as const)("writes no durable artifact under %s", async (policy, reason) => {
    const w = await workspace(policy);
    for (const kind of ["outlines", "documents", "maps"] as const) {
      expect(await policyCache().put(w.docs, kind, envelopeFor(w.docs, `docs/${kind}.md`), { v: 1 })).toEqual({ status: "refused", reason });
    }
    expect(fs.existsSync(cacheDir(w))).toBe(false);
  });

  it("stops serving earlier artifacts when the policy narrows, without reading or deleting them", async () => {
    const w = await workspace("derived-content");
    const env = envelopeFor(w.docs);
    await policyCache().put(w.docs, "outlines", env, { secretish: "payload-text" });
    let reads = 0;
    const inner = createIncarnationCache({ root: home });
    const counting: IncarnationCache = { put: inner.put.bind(inner), get: (...args) => { reads += 1; return inner.get(...args); } };
    for (const [policy, reason] of [["no-store", "policy-no-store"], ["metadata-only", "policy-metadata-only"]] as const) {
      await setPolicy(w.workspaceId, w.incarnationId, policy);
      const got = await policyCache(counting).get(w.docs, "outlines", env.artifactId);
      expect(got).toEqual({ status: "miss", reason });
      expect(JSON.stringify(got)).not.toContain("payload-text");
    }
    expect(reads).toBe(0);
    expect(fs.readdirSync(path.join(cacheDir(w), "outlines"))).toEqual([`${env.artifactId}.json`]);
    await setPolicy(w.workspaceId, w.incarnationId, "derived-content");
    expect(await policyCache().get(w.docs, "outlines", env.artifactId)).toMatchObject({ status: "hit" });
  });

  it("never caches a sensitive input, even under derived-content", async () => {
    const w = await workspace("derived-content");
    for (const file of [".env", "config/.env.local", "keys/server.pem", "keys/tls.key", "credentials.json"]) {
      const env = envelopeFor(w.src, file);
      expect(await policyCache().put(w.src, "outlines", env, { v: 1 })).toEqual({ status: "refused", reason: "sensitive-input" });
    }
    expect(fs.existsSync(cacheDir(w))).toBe(false);
    expect(await policyCache().put(w.src, "outlines", envelopeFor(w.src, ".env.example"), { v: 1 })).toEqual({ status: "created" });
  });

  it("does not serve a planted artifact for a sensitive input and does not return its payload", async () => {
    const w = await workspace("derived-content");
    const env = envelopeFor(w.src, "config/.env");
    await createIncarnationCache({ root: home }).put(w.src, "outlines", env, { token: "hunter2" });
    const got = await policyCache().get(w.src, "outlines", env.artifactId);
    expect(got).toEqual({ status: "miss", reason: "sensitive-input" });
    expect(JSON.stringify(got)).not.toContain("hunter2");
  });

  it("an artifact with several inputs is refused when any one is sensitive", async () => {
    const w = await workspace("derived-content");
    const env = buildArtifactEnvelope({
      workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.srcView, visibilityContext: w.srcContext,
      inputs: [
        { workspaceRelativePath: "src/a.ts", snapshot: SNAPSHOT },
        { workspaceRelativePath: "src/.env", snapshot: SNAPSHOT },
      ], transform: TRANSFORM,
    });
    expect(await policyCache().put(w.src, "maps", env, {})).toEqual({ status: "refused", reason: "sensitive-input" });
  });

  it("fails closed to no-store for an unregistered workspace, and an unknown value", async () => {
    const unregistered = await workspace("derived-content", false);
    expect(await policyCache().put(unregistered.docs, "outlines", envelopeFor(unregistered.docs), {})).toEqual({ status: "refused", reason: "policy-no-store" });
    for (const bad of ["everything", "DERIVED-CONTENT", ""]) {
      const w = await workspace(bad);
      expect(await policyCache().put(w.docs, "outlines", envelopeFor(w.docs), {})).toEqual({ status: "refused", reason: "policy-no-store" });
      expect(fs.existsSync(cacheDir(w))).toBe(false);
    }
  });

  it("treats metadata that fails its shape guard as quarantined, not as a default", async () => {
    const w = await workspace("derived-content", false);
    await createRecordStore({ root: home }).write(
      `workspaces/${w.workspaceId}/metadata.json`, metadata(w.workspaceId, w.incarnationId, 7), { expectedGeneration: 0 });
    const got = await policyCache().put(w.docs, "outlines", envelopeFor(w.docs), {});
    expect(got.status).toBe("quarantined");
    expect(fs.existsSync(cacheDir(w))).toBe(false);
  });

  it("reads only an own string cachePolicy from retention", () => {
    expect(readRetentionCachePolicy({ cachePolicy: "derived-content" })).toBe("derived-content");
    expect(readRetentionCachePolicy({ cachePolicy: "metadata-only" })).toBe("metadata-only");
    expect(readRetentionCachePolicy({ cachePolicy: "no-store" })).toBe("no-store");
    expect(readRetentionCachePolicy(Object.create({ cachePolicy: "derived-content" }))).toBeUndefined();
    expect(readRetentionCachePolicy({ cachePolicy: 1 })).toBeUndefined();
    expect(readRetentionCachePolicy({ cachePolicy: ["derived-content"] })).toBeUndefined();
    expect(readRetentionCachePolicy({})).toBeUndefined();
    expect(readRetentionCachePolicy(null)).toBeUndefined();
    expect(readRetentionCachePolicy("derived-content")).toBeUndefined();
  });

  it("reports quarantined metadata instead of defaulting, for put and get", async () => {
    const w = await workspace("derived-content");
    const env = envelopeFor(w.docs);
    await policyCache().put(w.docs, "outlines", env, { v: 1 });
    const q = await createWorkspaceRecordRegistry({ root: home }).quarantine(w.workspaceId, "test");
    expect(q.status).toBe("quarantined");
    const put = await policyCache().put(w.docs, "outlines", envelopeFor(w.docs, "docs/b.md"), {});
    const get = await policyCache().get(w.docs, "outlines", env.artifactId);
    expect(put).toMatchObject({ status: "quarantined" });
    expect(get).toMatchObject({ status: "quarantined" });
    expect(Object.keys(get).sort()).toEqual(["quarantinePath", "reason", "status"]);
    expect(fs.existsSync(path.join(cacheDir(w), "outlines", `${envelopeFor(w.docs, "docs/b.md").artifactId}.json`))).toBe(false);
  });

  it("throws on an unknown kind (including raw) and on a non-string id, writing nothing", async () => {
    const w = await workspace("no-store");
    const cache = policyCache();
    const env = envelopeFor(w.docs);
    await expect(cache.put(w.docs, "raw" as never, env, {})).rejects.toThrow(RangeError);
    await expect(cache.get(w.docs, "raw" as never, env.artifactId)).rejects.toThrow(RangeError);
    const d = await workspace("derived-content");
    await expect(cache.put({ ...d.docs, workspaceId: 5 as never }, "outlines", envelopeFor(d.docs), {})).rejects.toThrow();
    await expect(cache.put({ ...d.docs, incarnationId: {} as never }, "outlines", envelopeFor(d.docs), {})).rejects.toThrow();
    expect(fs.existsSync(cacheDir(d))).toBe(false);
  });

  it("keeps the docs-only view denied and the replaced incarnation refused through the policy cache", async () => {
    const w = await workspace("derived-content");
    const srcEnv = envelopeFor(w.src, "src/a.ts");
    const cache = policyCache();
    await cache.put(w.src, "outlines", srcEnv, { facts: "source-wide" });
    expect(await cache.get(w.docs, "outlines", srcEnv.artifactId)).toEqual({ status: "miss", reason: "view-mismatch" });
    const incC = generateTypedId("incarnation");
    await createIncarnationRecords({ root: home }).replace(w.workspaceId, w.incarnationId, {
      schemaVersion: 1, workspaceId: w.workspaceId, incarnationId: incC, incarnationStatus: "confirmed",
      evidence: { canonicalRoot: "/work/graft" }, createdAt: NOW, updatedAt: NOW,
    }, "same-path replacement");
    expect(await cache.get(w.src, "outlines", srcEnv.artifactId)).toEqual({ status: "miss", reason: "incarnation-not-attachable" });
  });

  it("applies each workspace's own policy when puts interleave, forced by a latch", async () => {
    const closed = await workspace("no-store");
    const open = await workspace("derived-content");
    const real = createWorkspaceCachePolicySource({ root: home });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const gated: CachePolicySource = {
      async resolve(workspaceId) {
        if (workspaceId === closed.workspaceId) await gate;
        return real.resolve(workspaceId);
      },
    };
    const cache = createPolicyCache({ cache: createIncarnationCache({ root: home }), policies: gated });
    const first = cache.put(closed.docs, "outlines", envelopeFor(closed.docs), { v: 1 });
    // The open workspace completes while the closed one is still parked at its policy read.
    const second = await cache.put(open.docs, "outlines", envelopeFor(open.docs), { v: 2 });
    expect(second).toEqual({ status: "created" });
    release();
    expect(await first).toEqual({ status: "refused", reason: "policy-no-store" });
    expect(fs.existsSync(cacheDir(closed))).toBe(false);
    expect(fs.existsSync(cacheDir(open))).toBe(true);
  });

  it("creates a concurrent put of one artifact once through the policy cache", async () => {
    const w = await workspace("derived-content");
    const env = envelopeFor(w.docs);
    const results = await Promise.all(Array.from({ length: 6 }, () => policyCache().put(w.docs, "maps", env, { n: 1 })));
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.status === "exists")).toHaveLength(5);
  });

  it("a get racing a policy narrowing serves only what the policy read allowed", async () => {
    const w = await workspace("derived-content");
    const env = envelopeFor(w.docs);
    await policyCache().put(w.docs, "outlines", env, { v: 1 });
    const real = createWorkspaceCachePolicySource({ root: home });
    let calls = 0;
    // The seam narrows the policy after the first resolve and before the second.
    const seam: CachePolicySource = {
      async resolve(workspaceId) {
        calls += 1;
        const result = await real.resolve(workspaceId);
        if (calls === 1) await setPolicy(w.workspaceId, w.incarnationId, "no-store");
        return result;
      },
    };
    const cache = createPolicyCache({ cache: createIncarnationCache({ root: home }), policies: seam });
    expect(await cache.get(w.docs, "outlines", env.artifactId)).toMatchObject({ status: "hit" });
    expect(await cache.get(w.docs, "outlines", env.artifactId)).toEqual({ status: "miss", reason: "policy-no-store" });
  });

  describe("exclusion precedence (G8.1)", () => {
    const excludable = () => {
      const repos = createRecordRepositories(createRecordStore({ root: home }));
      const cache = createPolicyCache({
        cache: createIncarnationCache({ root: home }),
        policies: createWorkspaceCachePolicySource({ root: home }),
        exclusions: createExclusionPolicy(repos),
      });
      return { repos, cache };
    };

    it("stops serving and writing while excluded, preserves the artifact, and serves again after include", async () => {
      const w = await workspace("derived-content");
      const { repos, cache } = excludable();
      const env = envelopeFor(w.docs);
      expect(await cache.put(w.docs, "outlines", env, { v: 1 })).toEqual({ status: "created" });
      await repos.exclusions.exclude(w.workspaceId);
      expect(await cache.get(w.docs, "outlines", env.artifactId)).toEqual({ status: "miss", reason: "workspace-excluded" });
      expect(await cache.put(w.docs, "maps", envelopeFor(w.docs, "docs/b.md"), { v: 2 })).toEqual({ status: "refused", reason: "workspace-excluded" });
      expect(fs.readdirSync(path.join(cacheDir(w), "outlines"))).toEqual([`${env.artifactId}.json`]);
      expect(fs.existsSync(path.join(cacheDir(w), "maps"))).toBe(false);
      await repos.exclusions.include(w.workspaceId);
      expect(await cache.get(w.docs, "outlines", env.artifactId)).toMatchObject({ status: "hit" });
    });

    it("does not serve an artifact when the exclude lands while it is being read", async () => {
      const w = await workspace("derived-content");
      const { repos } = excludable();
      const env = envelopeFor(w.docs);
      const inner = createIncarnationCache({ root: home });
      await inner.put(w.docs, "outlines", env, { v: 1 });
      const racing: IncarnationCache = {
        put: inner.put.bind(inner),
        get: async (...args) => {
          const got = await inner.get(...args);
          await repos.exclusions.exclude(w.workspaceId);
          return got;
        },
      };
      const cache = createPolicyCache({
        cache: racing,
        policies: createWorkspaceCachePolicySource({ root: home }),
        exclusions: createExclusionPolicy(repos),
      });
      expect(await cache.get(w.docs, "outlines", env.artifactId)).toEqual({ status: "miss", reason: "workspace-excluded" });
    });

    it("writes no artifact when the exclude lands while the policy is being resolved", async () => {
      const w = await workspace("derived-content");
      const { repos } = excludable();
      const real = createWorkspaceCachePolicySource({ root: home });
      const racing: CachePolicySource = {
        resolve: async (id) => {
          const resolved = await real.resolve(id);
          await repos.exclusions.exclude(w.workspaceId);
          return resolved;
        },
      };
      const cache = createPolicyCache({
        cache: createIncarnationCache({ root: home }),
        policies: racing,
        exclusions: createExclusionPolicy(repos),
      });
      expect(await cache.put(w.docs, "outlines", envelopeFor(w.docs), { v: 1 })).toEqual({ status: "refused", reason: "workspace-excluded" });
      expect(fs.existsSync(path.join(cacheDir(w), "outlines"))).toBe(false);
    });

    it("does not read the cache when excluded, and an unreadable registry reports quarantine", async () => {
      const w = await workspace("derived-content");
      const { repos, cache } = excludable();
      const env = envelopeFor(w.docs);
      await cache.put(w.docs, "outlines", env, { v: 1 });
      await repos.exclusions.exclude(w.workspaceId);
      fs.writeFileSync(path.join(home, "exclusions", "workspaces.json"), "{broken");
      expect(await cache.get(w.docs, "outlines", env.artifactId)).toMatchObject({ status: "quarantined" });
      expect(await cache.put(w.docs, "maps", envelopeFor(w.docs, "docs/c.md"), { v: 3 })).toMatchObject({ status: "quarantined" });
    });
  });
});
