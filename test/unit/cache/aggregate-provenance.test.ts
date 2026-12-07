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
import { createPolicyCache, createWorkspaceCachePolicySource } from "../../../src/cache/cache-policy.js";
import { createEpochCache } from "../../../src/cache/capability-epoch.js";
import { createAggregateCache, type AggregateCheck } from "../../../src/cache/aggregate-provenance.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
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

function check(overrides: { allowed?: (p: string) => boolean; snapshot?: (p: string) => typeof SNAPSHOT | undefined } = {}): AggregateCheck {
  return {
    allows: overrides.allowed ?? (() => true),
    currentSnapshot: overrides.snapshot ?? (() => ({ ...SNAPSHOT })),
  };
}

const partitioned = () => ({
  shape: "partitioned" as const,
  entries: FILES.map((path) => ({ path, fact: { symbols: [`secret-${path}`] } })),
});

describe("aggregate provenance", () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g46-")));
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

  it("serves an unfiltered aggregate when every input is allowed and unchanged", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    expect(await cache.put(w.src, env, partitioned())).toEqual({ status: "created" });
    const got = await cache.get(w.src, env.artifactId, check());
    expect(got).toEqual({ status: "hit", filtered: false, aggregate: partitioned() });
    expect(Object.keys(got)).toEqual(["status", "filtered", "aggregate"]);
  });

  it("filters a partitioned aggregate to the allowed paths and reveals nothing about omitted ones", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const got = await cache.get(w.src, env.artifactId, check({ allowed: (p) => p.startsWith("docs/") }));
    expect(got).toEqual({
      status: "hit", filtered: true,
      aggregate: { shape: "partitioned", entries: [{ path: "docs/a.md", fact: { symbols: ["secret-docs/a.md"] } }] },
    });
    const text = JSON.stringify(got);
    expect(text).not.toContain("src/");
    expect(text).not.toContain("secret-src");
  });

  it("returns an empty filtered aggregate when nothing is allowed", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    expect(await cache.get(w.src, env.artifactId, check({ allowed: () => false })))
      .toEqual({ status: "hit", filtered: true, aggregate: { shape: "partitioned", entries: [] } });
  });

  it("regenerates an opaque aggregate instead of filtering it", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, { shape: "opaque", value: { index: "secret-mixed" } });
    const denied = await cache.get(w.src, env.artifactId, check({ allowed: (p) => p !== "src/b.ts" }));
    expect(denied).toEqual({ status: "miss", reason: "not-separable" });
    expect(JSON.stringify(denied)).not.toContain("secret-mixed");
    expect(await cache.get(w.src, env.artifactId, check())).toEqual({ status: "hit", filtered: false, aggregate: { shape: "opaque", value: { index: "secret-mixed" } } });
  });

  it("never reuses facts after a same-path replacement, filtered or not", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const replaced = (p: string) => (p === "docs/a.md" ? { ...SNAPSHOT, fileIdentity: "dev1:ino77" } : { ...SNAPSHOT });
    expect(await cache.get(w.src, env.artifactId, check({ snapshot: replaced }))).toEqual({ status: "miss", reason: "input-changed" });
    expect(await cache.get(w.src, env.artifactId, check({ snapshot: replaced, allowed: (p) => p !== "src/a.ts" }))).toEqual({ status: "miss", reason: "input-changed" });
    expect(await cache.get(w.src, env.artifactId, check({ snapshot: (p) => (p === "src/b.ts" ? undefined : { ...SNAPSHOT }) }))).toEqual({ status: "miss", reason: "input-changed" });
  });

  it("does not snapshot a denied path", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const probed: string[] = [];
    await cache.get(w.src, env.artifactId, check({ allowed: (p) => p !== "src/a.ts", snapshot: (p) => { probed.push(p); return { ...SNAPSHOT }; } }));
    expect(probed).toEqual(["docs/a.md", "src/b.ts"]);
  });

  it("gives a docs-only view no source-wide facts", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const got = await cache.get(w.docs, env.artifactId, check());
    expect(got).toEqual({ status: "miss", reason: "view-mismatch" });
  });

  it("misses after a capability-floor raise and survives a restart before it", async () => {
    const w = await workspace();
    const env = envelopeForFiles(atEpoch(w.src, 1), FILES);
    await aggregates().put(atEpoch(w.src, 1), env, partitioned());
    expect(await aggregates().get(atEpoch(w.src, 1), env.artifactId, check())).toMatchObject({ status: "hit" });
    await epochs().raiseFloor({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.srcView }, 2);
    expect(await aggregates().get(atEpoch(w.src, 2), env.artifactId, check())).toEqual({ status: "miss", reason: "stale-epoch" });
  });

  it("misses on a stored payload that is not a well-formed aggregate for its envelope", async () => {
    const w = await workspace();
    const env = envelopeForFiles(w.src, FILES);
    await epochs().put(w.src, "maps", env, { shape: "partitioned", entries: [{ path: "docs/a.md", fact: 1 }] });
    expect(await aggregates().get(w.src, env.artifactId, check())).toEqual({ status: "miss", reason: "malformed-payload" });
    const env2 = envelopeForFiles(w.src, ["docs/a.md"]);
    await epochs().put(w.src, "maps", env2, { shape: "partitioned", entries: [{ path: "docs/a.md", fact: 1, extra: true }] });
    expect(await aggregates().get(w.src, env2.artifactId, check())).toEqual({ status: "miss", reason: "malformed-payload" });
  });

  it("rejects a put whose entries do not match the envelope inputs or carry foreign fields", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    const short = partitioned();
    await expect(cache.put(w.src, env, { ...short, entries: short.entries.slice(1) })).rejects.toThrow();
    await expect(cache.put(w.src, env, { ...short, entries: [...short.entries.slice(0, 2), { path: "src/zzz.ts", fact: null }] })).rejects.toThrow();
    await expect(cache.put(w.src, env, { ...short, extra: 1 } as never)).rejects.toThrow();
    await expect(cache.put(w.src, env, { shape: "graph", value: 1 } as never)).rejects.toThrow();
    const inherited = Object.create({ path: "docs/a.md" }) as Record<string, unknown>;
    inherited["fact"] = null;
    await expect(cache.put(w.src, env, { shape: "partitioned", entries: [inherited, ...short.entries.slice(1)] } as never)).rejects.toThrow();
    await expect(cache.put(w.src, env, { shape: "partitioned", entries: short.entries.map((e, i) => (i === 0 ? { path: 7, fact: null } : e)) } as never)).rejects.toThrow();
  });

  it("returns fresh copies, so mutating a result does not change later reads", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const first = await cache.get(w.src, env.artifactId, check());
    if (first.status !== "hit" || first.aggregate.shape !== "partitioned") throw new Error("expected hit");
    (first.aggregate.entries[0]?.fact as { symbols: string[] }).symbols.push("tampered");
    expect(await cache.get(w.src, env.artifactId, check())).toEqual({ status: "hit", filtered: false, aggregate: partitioned() });
  });

  it("does not store later mutations of the caller's aggregate", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    const input = partitioned();
    const pending = cache.put(w.src, env, input);
    (input.entries[0]?.fact as { symbols: string[] }).symbols.push("late");
    await pending;
    expect(await cache.get(w.src, env.artifactId, check())).toEqual({ status: "hit", filtered: false, aggregate: partitioned() });
  });

  it("rejects a check whose callbacks return the wrong types", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    await expect(cache.get(w.src, env.artifactId, { allows: (() => "yes") as never, currentSnapshot: () => ({ ...SNAPSHOT }) })).rejects.toThrow();
    await expect(cache.get(w.src, env.artifactId, { allows: () => true, currentSnapshot: (() => ({ ...SNAPSHOT, size: "1" })) as never })).rejects.toThrow();
  });

  it("serves concurrent readers independent, correctly filtered results", async () => {
    const w = await workspace();
    const cache = aggregates();
    const env = envelopeForFiles(w.src, FILES);
    await cache.put(w.src, env, partitioned());
    const [a, b] = await Promise.all([
      cache.get(w.src, env.artifactId, check({ allowed: (p) => p.startsWith("docs/") })),
      cache.get(w.src, env.artifactId, check()),
    ]);
    expect(a).toMatchObject({ status: "hit", filtered: true });
    expect(b).toEqual({ status: "hit", filtered: false, aggregate: partitioned() });
  });
});
