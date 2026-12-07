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
  type ArtifactSnapshot,
  type ExpectedArtifactContext,
} from "../../../src/cache/artifact-envelope.js";
import { createIncarnationCache } from "../../../src/cache/incarnation-cache.js";
import { createPolicyCache, createWorkspaceCachePolicySource } from "../../../src/cache/cache-policy.js";
import { createEpochCache } from "../../../src/cache/capability-epoch.js";
import { createAggregateCache, type AggregateCache, type AggregateCheck } from "../../../src/cache/aggregate-provenance.js";
import { createTruthAwareCache } from "../../../src/cache/truth-aware-filtering.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createWorkspaceRecordRegistry, type WorkspaceMetadata } from "../../../src/mcp/workspace-record-registry.js";

const NOW = "2026-12-06T00:00:00.000Z";
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1234, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;

function metadata(workspaceId: string, incarnationId: string): WorkspaceMetadata {
  return {
    schemaVersion: 1, workspaceId, displayName: "graft", canonicalRoot: "/work/graft", sanitizedRemotes: [],
    incarnationId, historyBindingIds: [], storage: { registry: "graft-managed", cache: "graft-managed" },
    createdAt: NOW, lastObservedAt: NOW,
    retention: { cachePolicy: "derived-content", workspaceBudgetBytes: 1024, ttlDays: 30 },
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

/** The same view and scope under another grant epoch: the envelope digest does not change. */
function atEpoch(ctx: ExpectedArtifactContext, grantEpoch: number): ExpectedArtifactContext {
  return { ...ctx, visibilityContext: { ...ctx.visibilityContext, grantEpoch } };
}

function envelopeForFiles(ctx: ExpectedArtifactContext, files: readonly string[]): ArtifactEnvelope {
  return buildArtifactEnvelope({
    workspaceId: ctx.workspaceId, incarnationId: ctx.incarnationId, workspaceViewId: ctx.workspaceViewId,
    visibilityContext: ctx.visibilityContext, inputs: files.map((f) => ({ workspaceRelativePath: f, snapshot: { ...SNAPSHOT } })), transform: ctx.transform,
  });
}


const FILES = ["docs/a.md", "src/a.ts", "src/b.ts"] as const;

function check(overrides: { allowed?: (p: string) => boolean; snapshot?: (p: string) => ArtifactSnapshot | undefined } = {}): AggregateCheck {
  return {
    allows: overrides.allowed ?? (() => true),
    currentSnapshot: overrides.snapshot ?? (() => ({ ...SNAPSHOT })),
  };
}

const partitioned = () => ({
  shape: "partitioned" as const,
  entries: FILES.map((path) => ({ path, fact: { symbols: [`secret-${path}`] } })),
});

describe("truth-aware filtering", () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g47-")));
    home = path.join(tmp, "home");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function workspace() {
    const workspaceId = generateTypedId("workspace");
    const incarnationId = generateTypedId("incarnation");
    await createIncarnationRecords({ root: home }).create({
      schemaVersion: 1, workspaceId, incarnationId, incarnationStatus: "confirmed",
      evidence: { canonicalRoot: "/work/graft" }, createdAt: NOW, updatedAt: NOW,
    });
    await createWorkspaceRecordRegistry({ root: home }).create(metadata(workspaceId, incarnationId));
    const c = contexts(workspaceId);
    return {
      workspaceId, incarnationId, ...c,
      docs: expected(workspaceId, incarnationId, c.docsView, c.docsContext),
      src: expected(workspaceId, incarnationId, c.srcView, c.srcContext),
    };
  }

  const epochs = () =>
    createEpochCache({
      cache: createPolicyCache({ cache: createIncarnationCache({ root: home }), policies: createWorkspaceCachePolicySource({ root: home }) }),
      floors: { root: home },
    });
  const aggregates = () => createAggregateCache({ cache: epochs() });
  const truthful = (inner: AggregateCache = aggregates()) => createTruthAwareCache({ cache: inner });

  const docsOnly = (p: string) => p.startsWith("docs/");

  it("labels an unfiltered aggregate complete under either claim", async () => {
    const w = await workspace();
    const cache = truthful();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    for (const claim of ["whole-scope", "restricted-scope"] as const) {
      const got = await cache.get(w.src, env.artifactId, check(), claim);
      expect(got).toEqual({ status: "complete", aggregate: partitioned() });
      expect(Object.keys(got)).toEqual(["status", "aggregate"]);
    }
  });

  it("labels a filtered aggregate partial for a restricted-scope claim, with only allowed entries", async () => {
    const w = await workspace();
    const cache = truthful();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const got = await cache.get(w.src, env.artifactId, check({ allowed: docsOnly }), "restricted-scope");
    expect(got).toEqual({ status: "partial", aggregate: { shape: "partitioned", entries: [{ path: "docs/a.md", fact: { symbols: ["secret-docs/a.md"] } }] } });
    expect(JSON.stringify(got)).not.toContain("src/");
  });

  it("returns insufficient, never a filtered aggregate, for a whole-scope claim over hidden inputs", async () => {
    const w = await workspace();
    const cache = truthful();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const one = await cache.get(w.src, env.artifactId, check({ allowed: (p) => p !== "src/b.ts" }), "whole-scope");
    const all = await cache.get(w.src, env.artifactId, check({ allowed: () => false }), "whole-scope");
    expect(one).toEqual({ status: "insufficient", reason: "partial-scope" });
    expect(all).toEqual(one);
    expect(Object.keys(one)).toEqual(["status", "reason"]);
    expect(JSON.stringify(one)).not.toContain("secret");
  });

  it("returns insufficient for an opaque aggregate over hidden inputs under either claim", async () => {
    const w = await workspace();
    const cache = truthful();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, { shape: "opaque", value: { index: "secret-mixed" } });
    for (const claim of ["whole-scope", "restricted-scope"] as const) {
      const got = await cache.get(w.src, env.artifactId, check({ allowed: docsOnly }), claim);
      expect(got).toEqual({ status: "insufficient", reason: "not-separable" });
    }
    expect(await cache.get(w.src, env.artifactId, check(), "whole-scope")).toEqual({ status: "complete", aggregate: { shape: "opaque", value: { index: "secret-mixed" } } });
  });

  it("gives a docs-only view no source-wide facts labelled complete", async () => {
    const w = await workspace();
    const cache = truthful();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    expect(await cache.get(w.docs, env.artifactId, check({ allowed: docsOnly }), "whole-scope")).toMatchObject({ status: "miss" });
    const narrowed = await cache.get(w.src, env.artifactId, check({ allowed: docsOnly }), "whole-scope");
    expect(narrowed.status).toBe("insufficient");
  });

  it("never reuses facts after a same-path replacement", async () => {
    const w = await workspace();
    const cache = truthful();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const replaced = check({ snapshot: (p) => (p === "docs/a.md" ? { ...SNAPSHOT, sha256: "f".repeat(64) } : { ...SNAPSHOT }) });
    expect(await cache.get(w.src, env.artifactId, replaced, "restricted-scope")).toEqual({ status: "miss", reason: "input-changed" });
  });

  it("rejects an unknown or non-string claim before touching the cache", async () => {
    let calls = 0;
    const inner: AggregateCache = { put: () => { throw new Error("unused"); }, get: () => { calls += 1; return Promise.resolve({ status: "miss", reason: "x" }); } };
    const cache = truthful(inner);
    const w = await workspace();
    for (const bad of ["complete", "", undefined, null, 1, { toString: () => "whole-scope" }, Object.create({ a: 1 })]) {
      await expect(cache.get(w.src, "id", check(), bad as never)).rejects.toThrow(TypeError);
    }
    expect(calls).toBe(0);
  });

  it("projects fresh named fields and never echoes extra or inherited inner fields", async () => {
    const w = await workspace();
    const entries = [{ path: "docs/a.md", fact: { n: 1 } }];
    const aggregate = { shape: "partitioned" as const, entries };
    const hit = Object.assign(Object.create({ status: "miss", inherited: true }) as object, { status: "hit", filtered: true, aggregate, leak: "secret" });
    const inner: AggregateCache = { put: () => { throw new Error("unused"); }, get: () => Promise.resolve(hit as never) };
    const got = await truthful(inner).get(w.src, "id", check(), "restricted-scope");
    expect(got).toEqual({ status: "partial", aggregate: { shape: "partitioned", entries: [{ path: "docs/a.md", fact: { n: 1 } }] } });
    expect(Object.keys(got)).toEqual(["status", "aggregate"]);
    if (got.status !== "partial" || got.aggregate.shape !== "partitioned") throw new Error("unexpected");
    expect(got.aggregate).not.toBe(aggregate);
    expect(got.aggregate.entries[0]).not.toBe(entries[0]);
    entries[0].fact.n = 2;
    expect(got.aggregate.entries[0]?.fact).toEqual({ n: 1 });
  });

  it("passes quarantine through as a closed-shape projection and fails closed", async () => {
    const w = await workspace();
    const q = { status: "quarantined" as const, quarantinePath: "/q/x", reason: "bad", extra: "leak" };
    const inner: AggregateCache = { put: () => { throw new Error("unused"); }, get: () => Promise.resolve(q) };
    const got = await truthful(inner).get(w.src, "id", check(), "whole-scope");
    expect(got).toEqual({ status: "quarantined", quarantinePath: "/q/x", reason: "bad" });
    expect(Object.keys(got)).toEqual(["status", "quarantinePath", "reason"]);
  });

  it("serves concurrent readers with different claims independent verdicts", async () => {
    const w = await workspace();
    const cache = truthful();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const narrowed = () => check({ allowed: docsOnly });
    const [a, b, c] = await Promise.all([
      cache.get(w.src, env.artifactId, narrowed(), "whole-scope"),
      cache.get(w.src, env.artifactId, narrowed(), "restricted-scope"),
      cache.get(w.src, env.artifactId, check(), "whole-scope"),
    ]);
    expect([a.status, b.status, c.status]).toEqual(["insufficient", "partial", "complete"]);
  });

  it("survives a restart: a fresh cache over the same store gives the same verdict", async () => {
    const w = await workspace();
    const env = envelopeForFiles(w.src, FILES);
    await truthful().put(w.src, env, partitioned());
    expect((await truthful().get(w.src, env.artifactId, check({ allowed: docsOnly }), "whole-scope")).status).toBe("insufficient");
  });
});
