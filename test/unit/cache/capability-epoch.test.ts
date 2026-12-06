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

function envelopeFor(ctx: ExpectedArtifactContext, file = "docs/a.md", size = 1234): ArtifactEnvelope {
  return buildArtifactEnvelope({
    workspaceId: ctx.workspaceId, incarnationId: ctx.incarnationId, workspaceViewId: ctx.workspaceViewId,
    visibilityContext: ctx.visibilityContext, inputs: [{ workspaceRelativePath: file, snapshot: { ...SNAPSHOT, size } }], transform: ctx.transform,
  });
}

describe("capability-epoch invalidation", () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g45-")));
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

  const epochCache = (inner: IncarnationCache = createIncarnationCache({ root: home })) =>
    createEpochCache({
      cache: createPolicyCache({ cache: inner, policies: createWorkspaceCachePolicySource({ root: home }) }),
      floors: { root: home },
    });

  const target = (w: { workspaceId: string; incarnationId: string }, workspaceViewId: string) =>
    ({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId });

  it("serves an artifact at or above the floor and misses one produced below it, returning no payload", async () => {
    const w = await workspace();
    const cache = epochCache();
    const old = envelopeFor(atEpoch(w.docs, 3), "docs/old.md");
    const fresh = envelopeFor(atEpoch(w.docs, 5), "docs/fresh.md");
    expect(await cache.put(atEpoch(w.docs, 3), "outlines", old, { symbols: ["old-secret"] })).toEqual({ status: "created" });
    expect(await cache.put(atEpoch(w.docs, 5), "outlines", fresh, { symbols: ["fresh"] })).toEqual({ status: "created" });
    expect((await cache.raiseFloor(target(w, w.docsView), 5)).status).toBe("raised");
    const stale = await cache.get(atEpoch(w.docs, 5), "outlines", old.artifactId);
    expect(stale).toEqual({ status: "miss", reason: "stale-epoch" });
    expect(JSON.stringify(stale)).not.toContain("old-secret");
    expect(await cache.get(atEpoch(w.docs, 5), "outlines", fresh.artifactId)).toEqual({ status: "hit", envelope: fresh, payload: { symbols: ["fresh"] } });
  });

  it("misses and refuses a put when the requesting grant epoch is below the floor", async () => {
    const w = await workspace();
    const cache = epochCache();
    const env = envelopeFor(w.docs);
    await cache.put(atEpoch(w.docs, 9), "outlines", env, { v: 1 });
    await cache.raiseFloor(target(w, w.docsView), 4);
    expect(await cache.get(atEpoch(w.docs, 3), "outlines", env.artifactId)).toEqual({ status: "miss", reason: "stale-epoch" });
    expect(await cache.put(atEpoch(w.docs, 3), "maps", envelopeFor(w.docs, "docs/b.md"), { v: 1 })).toEqual({ status: "refused", reason: "stale-epoch" });
    expect(await cache.get(atEpoch(w.docs, 4), "outlines", env.artifactId)).toMatchObject({ status: "hit" });
  });

  it("scopes a floor to one view", async () => {
    const w = await workspace();
    const cache = epochCache();
    const env = envelopeFor(atEpoch(w.src, 1), "src/a.ts");
    await cache.put(atEpoch(w.src, 1), "outlines", env, { v: 1 });
    await cache.raiseFloor(target(w, w.docsView), 50);
    expect(await cache.get(atEpoch(w.src, 1), "outlines", env.artifactId)).toMatchObject({ status: "hit" });
  });

  it("keeps the floor across a restart", async () => {
    const w = await workspace();
    const env = envelopeFor(atEpoch(w.docs, 2));
    await epochCache().put(atEpoch(w.docs, 2), "outlines", env, { v: 1 });
    await epochCache().raiseFloor(target(w, w.docsView), 6);
    expect(await epochCache().get(atEpoch(w.docs, 6), "outlines", env.artifactId)).toEqual({ status: "miss", reason: "stale-epoch" });
  });

  it("never lowers the floor and treats an equal raise as unchanged", async () => {
    const w = await workspace();
    const cache = epochCache();
    expect(await cache.raiseFloor(target(w, w.docsView), 5)).toEqual({ status: "raised", minEpoch: 5 });
    expect(await cache.raiseFloor(target(w, w.docsView), 5)).toEqual({ status: "unchanged", minEpoch: 5 });
    expect(await cache.raiseFloor(target(w, w.docsView), 4)).toEqual({ status: "refused", reason: "floor-regression", minEpoch: 5 });
    expect(await cache.raiseFloor(target(w, w.docsView), 8)).toEqual({ status: "raised", minEpoch: 8 });
  });

  it("converges concurrent raises on the maximum", async () => {
    const w = await workspace();
    const cache = epochCache();
    await Promise.all([7, 3, 9, 5, 1].map((n) => cache.raiseFloor(target(w, w.docsView), n)));
    expect(await cache.raiseFloor(target(w, w.docsView), 9)).toEqual({ status: "unchanged", minEpoch: 9 });
  });

  it("never serves an artifact whose put was already past the floor check when the floor rose", async () => {
    const w = await workspace();
    const env = envelopeFor(atEpoch(w.docs, 2));
    let reachedPut!: () => void;
    let release!: () => void;
    const atPut = new Promise<void>((r) => { reachedPut = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const real = createIncarnationCache({ root: home });
    const latched: IncarnationCache = {
      get: real.get.bind(real),
      put: async (...args) => { reachedPut(); await gate; return real.put(...args); },
    };
    const racing = epochCache(latched).put(atEpoch(w.docs, 2), "outlines", env, { v: 1 });
    await atPut;
    await epochCache().raiseFloor(target(w, w.docsView), 3);
    release();
    expect(await racing).toEqual({ status: "created" });
    expect(await epochCache().get(atEpoch(w.docs, 3), "outlines", env.artifactId)).toEqual({ status: "miss", reason: "stale-epoch" });
  });

  it.each([
    ["the artifact was produced below the raised floor", 2, 5],
    ["the requesting grant epoch is below the raised floor", 5, 2],
  ])("misses a get past the floor check when the floor rose and %s", async (_name, producedAt, requestAt) => {
    const w = await workspace();
    const env = envelopeFor(atEpoch(w.docs, producedAt));
    expect(await epochCache().put(atEpoch(w.docs, producedAt), "outlines", env, { secret: "revoked" })).toEqual({ status: "created" });
    let reachedGet!: () => void;
    let release!: () => void;
    const atGet = new Promise<void>((r) => { reachedGet = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const real = createIncarnationCache({ root: home });
    const latched: IncarnationCache = {
      get: async (...args) => { reachedGet(); await gate; return real.get(...args); },
      put: real.put.bind(real),
    };
    const racing = epochCache(latched).get(atEpoch(w.docs, requestAt), "outlines", env.artifactId);
    await atGet;
    expect((await epochCache().raiseFloor(target(w, w.docsView), 3)).status).toBe("raised");
    release();
    const result = await racing;
    expect(result).toEqual({ status: "miss", reason: "stale-epoch" });
    expect(JSON.stringify(result)).not.toContain("revoked");
  });

  it("fails closed when the floor record is quarantined or names another view", async () => {
    const w = await workspace();
    const env = envelopeFor(w.docs);
    await epochCache().put(w.docs, "outlines", env, { v: 1 });
    const rel = `workspaces/${w.workspaceId}/incarnations/${w.incarnationId}/cache/epoch-floors/${w.docsView}.json`;
    await createRecordStore({ root: home }).write(rel, {
      schemaVersion: 1, workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.srcView, minEpoch: 0,
    }, { expectedGeneration: 0 });
    const cache = epochCache();
    expect((await cache.get(w.docs, "outlines", env.artifactId)).status).toBe("quarantined");
    expect((await cache.put(w.docs, "maps", envelopeFor(w.docs, "docs/c.md"), {})).status).toBe("quarantined");
    expect((await cache.raiseFloor(target(w, w.docsView), 1)).status).toBe("quarantined");
  });

  it("misses an artifact stored without a producing epoch", async () => {
    const w = await workspace();
    const env = envelopeFor(w.docs);
    await createIncarnationCache({ root: home }).put(w.docs, "outlines", env, { raw: true });
    expect(await epochCache().get(w.docs, "outlines", env.artifactId)).toEqual({ status: "miss", reason: "epoch-unrecorded" });
  });

  it("rejects malformed epochs, non-string IDs and inherited context fields without writing", async () => {
    const w = await workspace();
    const cache = epochCache();
    const env = envelopeFor(w.docs);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "3" as unknown as number]) {
      await expect(cache.put(atEpoch(w.docs, bad), "outlines", env, {})).rejects.toThrow(TypeError);
      await expect(cache.get(atEpoch(w.docs, bad), "outlines", env.artifactId)).rejects.toThrow(TypeError);
      await expect(cache.raiseFloor(target(w, w.docsView), bad)).rejects.toThrow(TypeError);
    }
    const nonString = { ...w.docs, workspaceId: 7 as unknown as string };
    await expect(cache.get(nonString, "outlines", env.artifactId)).rejects.toThrow(TypeError);
    await expect(cache.raiseFloor({ ...target(w, w.docsView), workspaceViewId: 7 as unknown as string }, 1)).rejects.toThrow(TypeError);
    const inherited = { ...w.docs, visibilityContext: Object.create({ ...w.docs.visibilityContext }) as VisibilityContext };
    await expect(cache.get(inherited, "outlines", env.artifactId)).rejects.toThrow(TypeError);
    const epochOnly = Object.assign(Object.create({ grantEpoch: 9 }) as object, { ...w.docs.visibilityContext, grantEpoch: undefined }) as VisibilityContext;
    await expect(cache.get({ ...w.docs, visibilityContext: epochOnly }, "outlines", env.artifactId)).rejects.toThrow(TypeError);
    expect(fs.existsSync(path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId, "cache"))).toBe(false);
  });

  it("stores a plain copy of the payload, not the caller's object", async () => {
    const w = await workspace();
    const cache = epochCache();
    const env = envelopeFor(w.docs);
    let reads = 0;
    const payload = { get symbols(): string[] { reads += 1; return ["a"]; } };
    await expect(cache.put(w.docs, "outlines", env, payload as never)).rejects.toThrow(TypeError);
    expect(reads).toBe(0);
    await expect(cache.put(w.docs, "outlines", env, new Date() as never)).rejects.toThrow(TypeError);
  });

  it("keeps the goalpost: a docs view gets no source-wide artifact and a replaced file reuses nothing", async () => {
    const w = await workspace();
    const cache = epochCache();
    const wide = envelopeFor(w.src, "src/a.ts");
    await cache.put(w.src, "outlines", wide, { all: "source" });
    const crossView = await cache.get(w.docs, "outlines", wide.artifactId);
    expect(crossView).toEqual({ status: "miss", reason: "view-mismatch" });
    expect(JSON.stringify(crossView)).not.toContain("source");
    expect(await cache.get({ ...w.docs, workspaceViewId: w.srcView }, "outlines", wide.artifactId)).toMatchObject({ status: "miss" });
    const replaced = envelopeFor(w.src, "src/a.ts", 9999);
    expect(replaced.artifactId).not.toBe(wide.artifactId);
    expect(await cache.get(w.src, "outlines", replaced.artifactId)).toEqual({ status: "miss", reason: "absent" });
  });
});
