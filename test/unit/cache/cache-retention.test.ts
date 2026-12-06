import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, type VisibilityContext } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { buildArtifactEnvelope, type ArtifactEnvelope, type ExpectedArtifactContext } from "../../../src/cache/artifact-envelope.js";
import { createIncarnationCache } from "../../../src/cache/incarnation-cache.js";
import { createPolicyCache, createWorkspaceCachePolicySource } from "../../../src/cache/cache-policy.js";
import { createEpochCache, type EpochCache } from "../../../src/cache/capability-epoch.js";
import { createCachePruner } from "../../../src/cache/cache-prune.js";
import { createCacheMaintenance, createRetainedCache } from "../../../src/cache/cache-retention.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { createWorkspaceRecordRegistry, type WorkspaceMetadata } from "../../../src/mcp/workspace-record-registry.js";

const START = Date.parse("2026-12-06T00:00:00.000Z");
const DAY = 86_400_000;
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;

function visibility(workspaceId: string) {
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const open = (viewId: string): VisibilityContext => {
    const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
    capabilities.attach(g.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [viewId] }, actions: ["status"] });
    const r = views.open(g.credential, viewId);
    if (!r.ok) throw new Error("open failed");
    return r.visibilityContext;
  };
  const a = views.define(workspaceId, { root: "docs/", include: ["**/*"], exclude: [] });
  const b = views.define(workspaceId, { root: "", include: ["**/*"], exclude: [] });
  return { a, b, ctxA: open(a), ctxB: open(b) };
}

describe("cache retention and budgets (G4.8, #511)", () => {
  let tmp: string;
  let home: string;
  let nowMs: number;
  const now = () => new Date(nowMs);

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g48-")));
    home = path.join(tmp, "home");
    nowMs = START;
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function workspace(retention: Partial<WorkspaceMetadata["retention"]> = {}) {
    const workspaceId = generateTypedId("workspace");
    const incarnationId = generateTypedId("incarnation");
    const stamp = now().toISOString();
    await createIncarnationRecords({ root: home }).create({
      schemaVersion: 1, workspaceId, incarnationId, incarnationStatus: "confirmed",
      evidence: { canonicalRoot: "/work/graft" }, createdAt: stamp, updatedAt: stamp,
    });
    await createWorkspaceRecordRegistry({ root: home }).create({
      schemaVersion: 1, workspaceId, displayName: "graft", canonicalRoot: "/work/graft", sanitizedRemotes: [],
      incarnationId, historyBindingIds: [], storage: { registry: "graft-managed", cache: "graft-managed" },
      createdAt: stamp, lastObservedAt: stamp,
      retention: { cachePolicy: "derived-content", workspaceBudgetBytes: 1_000_000, ttlDays: 30, ...retention },
    });
    const v = visibility(workspaceId);
    const ctx = (viewId: string, c: VisibilityContext, epoch = 0): ExpectedArtifactContext => ({
      workspaceId, incarnationId, workspaceViewId: viewId,
      visibilityContext: { ...c, grantEpoch: epoch }, transform: TRANSFORM,
    });
    return { workspaceId, incarnationId, docsView: v.a, srcView: v.b, docs: (e = 0) => ctx(v.a, v.ctxA, e), src: (e = 0) => ctx(v.b, v.ctxB, e) };
  }

  const envelope = (c: ExpectedArtifactContext, file: string): ArtifactEnvelope =>
    buildArtifactEnvelope({
      workspaceId: c.workspaceId, incarnationId: c.incarnationId, workspaceViewId: c.workspaceViewId,
      visibilityContext: c.visibilityContext, inputs: [{ workspaceRelativePath: file, snapshot: SNAPSHOT }], transform: c.transform,
    });

  const epochCache = (): EpochCache =>
    createEpochCache({
      cache: createPolicyCache({ cache: createIncarnationCache({ root: home }), policies: createWorkspaceCachePolicySource({ root: home }) }),
      floors: { root: home },
    });

  const retained = (extra: { viewBudgetBytes?: number; globalBudgetBytes?: number; isExcluded?: (p: string) => boolean } = {}) =>
    createRetainedCache({ cache: epochCache(), root: home, now, ...extra });

  const pad = (n = 1200) => ({ pad: "x".repeat(n) });

  describe("replace a stale-produced artifact (#511)", () => {
    it("a valid put after a floor raise replaces the stale artifact and serves the new payload", async () => {
      const w = await workspace();
      const cache = epochCache();
      const env = envelope(w.docs(2), "docs/a.md");
      expect(await cache.put(w.docs(2), "outlines", env, { v: "old" })).toEqual({ status: "created" });
      await cache.raiseFloor({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView }, 3);
      expect((await cache.get(w.docs(3), "outlines", env.artifactId)).status).toBe("miss");
      expect(await cache.put(w.docs(3), "outlines", env, { v: "new" })).toEqual({ status: "created" });
      const got = await cache.get(w.docs(3), "outlines", env.artifactId);
      expect(got).toMatchObject({ status: "hit", payload: { v: "new" } });
    });

    it("an existing artifact that is not stale is kept and reported as existing", async () => {
      const w = await workspace();
      const cache = epochCache();
      const env = envelope(w.docs(3), "docs/a.md");
      await cache.put(w.docs(3), "outlines", env, { v: "first" });
      expect(await cache.put(w.docs(3), "outlines", env, { v: "second" })).toEqual({ status: "exists" });
      expect(await cache.get(w.docs(3), "outlines", env.artifactId)).toMatchObject({ status: "hit", payload: { v: "first" } });
    });

    it("two replacements racing over one stale artifact leave exactly one winner", async () => {
      const w = await workspace();
      const cache = epochCache();
      const env = envelope(w.docs(1), "docs/a.md");
      await cache.put(w.docs(1), "outlines", env, { v: "old" });
      await cache.raiseFloor({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView }, 2);
      const results = await Promise.all([
        cache.put(w.docs(2), "outlines", env, { v: "A" }),
        cache.put(w.docs(2), "outlines", env, { v: "B" }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(["created", "exists"]);
    });
  });

  describe("budgets", () => {
    it("refuses a put that would exceed the workspace budget and admits one that fits", async () => {
      const w = await workspace({ workspaceBudgetBytes: 3000 });
      const cache = retained();
      expect(await cache.put(w.docs(), "outlines", envelope(w.docs(), "docs/a.md"), pad())).toEqual({ status: "created" });
      expect(await cache.put(w.docs(), "outlines", envelope(w.docs(), "docs/b.md"), pad())).toEqual({
        status: "refused", reason: "budget-exceeded", scope: "workspace",
      });
      expect(await cache.put(w.docs(), "outlines", envelope(w.docs(), "docs/c.md"), { n: 1 })).toEqual({ status: "created" });
    });

    it("applies the per-view budget to one view only", async () => {
      const w = await workspace();
      const cache = retained({ viewBudgetBytes: 3000 });
      await cache.put(w.docs(), "outlines", envelope(w.docs(), "docs/a.md"), pad());
      expect(await cache.put(w.docs(), "outlines", envelope(w.docs(), "docs/b.md"), pad()))
        .toEqual({ status: "refused", reason: "budget-exceeded", scope: "view" });
      expect(await cache.put(w.src(), "outlines", envelope(w.src(), "src/b.ts"), pad())).toEqual({ status: "created" });
    });

    it("applies the global budget across workspaces", async () => {
      const w1 = await workspace();
      const w2 = await workspace();
      const cache = retained({ globalBudgetBytes: 3000 });
      await cache.put(w1.docs(), "outlines", envelope(w1.docs(), "docs/a.md"), pad());
      expect(await cache.put(w2.docs(), "outlines", envelope(w2.docs(), "docs/a.md"), pad()))
        .toEqual({ status: "refused", reason: "budget-exceeded", scope: "global" });
    });

    it("concurrent puts cannot jointly overshoot a budget", async () => {
      const w = await workspace({ workspaceBudgetBytes: 3000 });
      const cache = retained();
      const results = await Promise.all(["a", "b", "c"].map((n) =>
        cache.put(w.docs(), "outlines", envelope(w.docs(), `docs/${n}.md`), pad())));
      expect(results.filter((r) => r.status === "created")).toHaveLength(1);
      expect(results.filter((r) => r.status === "refused")).toHaveLength(2);
    });

    it("replacing a stale artifact counts only the size difference", async () => {
      const w = await workspace({ workspaceBudgetBytes: 3000 });
      const cache = retained();
      const env = envelope(w.docs(1), "docs/a.md");
      await cache.put(w.docs(1), "outlines", env, pad());
      await epochCache().raiseFloor({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView }, 2);
      expect(await cache.put(w.docs(2), "outlines", env, pad())).toEqual({ status: "created" });
    });

    it("rejects an unusable limit instead of defaulting it", async () => {
      const w = await workspace({ workspaceBudgetBytes: -1 });
      expect(await retained().put(w.docs(), "outlines", envelope(w.docs(), "docs/a.md"), {}))
        .toEqual({ status: "refused", reason: "retention-invalid" });
    });

    it("fails closed when the workspace metadata record is quarantined", async () => {
      const w = await workspace();
      await createRecordStore({ root: home }).quarantine(`workspaces/${w.workspaceId}/metadata.json`, "test");
      const result = await retained().put(w.docs(), "outlines", envelope(w.docs(), "docs/a.md"), {});
      expect(result.status).toBe("quarantined");
    });
  });

  describe("ttl", () => {
    it("serves within the ttl, then misses expired with no payload", async () => {
      const w = await workspace({ ttlDays: 1 });
      const cache = retained();
      const env = envelope(w.docs(), "docs/a.md");
      await cache.put(w.docs(), "outlines", env, { secret: "s" });
      nowMs = START + DAY - 1;
      expect(await cache.get(w.docs(), "outlines", env.artifactId)).toMatchObject({ status: "hit", payload: { secret: "s" } });
      nowMs = START + DAY + 1;
      const late = await cache.get(w.docs(), "outlines", env.artifactId);
      expect(late).toEqual({ status: "miss", reason: "expired" });
    });

    it("treats an artifact with no readable age as expired", async () => {
      const w = await workspace();
      const env = envelope(w.docs(), "docs/a.md");
      await epochCache().put(w.docs(), "outlines", env, { raw: true });
      expect(await retained().get(w.docs(), "outlines", env.artifactId)).toEqual({ status: "miss", reason: "expired" });
    });
  });

  describe("maintenance", () => {
    const maintenance = (extra: { viewBudgetBytes?: number; globalBudgetBytes?: number; isExcluded?: (p: string) => boolean } = {}) =>
      createCacheMaintenance({ root: home, now, pruner: createCachePruner({ root: home, now }), ...extra });

    it("selects excluded, stale and expired targets and deletes nothing itself", async () => {
      const w = await workspace({ ttlDays: 1 });
      const cache = retained({ isExcluded: () => false });
      const keep = envelope(w.docs(2), "docs/keep.md");
      const excluded = envelope(w.docs(2), "docs/secret.md");
      const stale = envelope(w.docs(1), "docs/stale.md");
      await cache.put(w.docs(1), "outlines", stale, { n: 1 });
      await cache.put(w.docs(2), "outlines", excluded, { n: 2 });
      await epochCache().raiseFloor({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView }, 2);
      nowMs = START + DAY / 2;
      await cache.put(w.docs(2), "outlines", keep, { n: 3 });
      const old = envelope(w.docs(2), "docs/old.md");
      nowMs = START;
      await cache.put(w.docs(2), "maps", old, { n: 4 });
      nowMs = START + DAY + 1;
      const dir = path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId, "cache");
      const before = fs.readdirSync(path.join(dir, "outlines")).sort();
      const plan = await maintenance({ isExcluded: (p) => p === "docs/secret.md" }).plan(w.workspaceId, w.incarnationId);
      expect(plan).toEqual({
        status: "selected",
        evict: expect.arrayContaining([
          { target: `cache/outlines/${excluded.artifactId}`, reason: "excluded-input" },
          { target: `cache/outlines/${stale.artifactId}`, reason: "stale-epoch" },
          { target: `cache/maps/${old.artifactId}`, reason: "expired" },
        ]),
      });
      if (plan.status !== "selected") throw new Error("unreachable");
      expect(plan.evict.map((e) => e.target)).not.toContain(`cache/outlines/${keep.artifactId}`);
      expect(fs.readdirSync(path.join(dir, "outlines")).sort()).toEqual(before);
    });

    it("sheds oldest artifacts first until the view budget fits", async () => {
      const w = await workspace();
      const cache = retained();
      const ids: string[] = [];
      for (const [i, f] of ["a", "b", "c"].entries()) {
        nowMs = START + i * 1000;
        const env = envelope(w.docs(), `docs/${f}.md`);
        ids.push(env.artifactId);
        expect(await cache.put(w.docs(), "outlines", env, pad())).toEqual({ status: "created" });
      }
      nowMs = START + 10_000;
      const plan = await maintenance({ viewBudgetBytes: 4500 }).plan(w.workspaceId, w.incarnationId);
      expect(plan).toEqual({ status: "selected", evict: [
        { target: `cache/outlines/${ids[0] ?? ""}`, reason: "over-budget" },
      ] });
    });

    it("sheds only this incarnation's artifacts to fit the global budget", async () => {
      const other = await workspace();
      const w = await workspace();
      const cache = retained();
      const oursOld = envelope(w.docs(), "docs/old.md");
      nowMs = START;
      await cache.put(w.docs(), "outlines", oursOld, pad());
      nowMs = START + 1000;
      await cache.put(w.docs(), "outlines", envelope(w.docs(), "docs/new.md"), pad());
      await cache.put(other.docs(), "outlines", envelope(other.docs(), "docs/a.md"), pad());
      const plan = await maintenance({ globalBudgetBytes: 5000 }).plan(w.workspaceId, w.incarnationId);
      expect(plan).toEqual({ status: "selected", evict: [{ target: `cache/outlines/${oursOld.artifactId}`, reason: "over-budget" }] });
    });

    it("hands the exact selection to the pruner, which deletes only that", async () => {
      const w = await workspace({ ttlDays: 1 });
      const cache = retained();
      const old = envelope(w.docs(), "docs/old.md");
      await cache.put(w.docs(), "outlines", old, { n: 1 });
      nowMs = START + DAY;
      const fresh = envelope(w.docs(), "docs/fresh.md");
      await cache.put(w.docs(), "outlines", fresh, { n: 2 });
      nowMs = START + DAY + 1;
      const pruner = createCachePruner({ root: home, now });
      const planned = await createCacheMaintenance({ root: home, now, pruner }).planPrune(w.workspaceId, w.incarnationId);
      if (planned.status !== "planned") throw new Error("not planned");
      expect(planned.plan.effects.targets).toEqual([`cache/outlines/${old.artifactId}`]);
      expect(await pruner.commit({ plan: planned.plan, idempotencyKey: "m1" })).toMatchObject({ status: "committed" });
      expect((await retained().get(w.docs(), "outlines", fresh.artifactId)).status).toBe("hit");
      expect((await retained().get(w.docs(), "outlines", old.artifactId)).status).toBe("miss");
    });

    it("reports nothing to evict, and fails closed on a quarantined floor", async () => {
      const w = await workspace();
      const cache = retained();
      const env = envelope(w.docs(), "docs/a.md");
      await cache.put(w.docs(), "outlines", env, { n: 1 });
      expect(await maintenance().plan(w.workspaceId, w.incarnationId)).toEqual({ status: "selected", evict: [] });
      expect(await maintenance().planPrune(w.workspaceId, w.incarnationId)).toEqual({ status: "nothing-to-evict" });
      await createRecordStore({ root: home }).write(
        `workspaces/${w.workspaceId}/incarnations/${w.incarnationId}/cache/epoch-floors/${w.docsView}.json`,
        { schemaVersion: 1, workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.srcView, minEpoch: 0 },
        { expectedGeneration: 0 },
      );
      expect((await maintenance().plan(w.workspaceId, w.incarnationId)).status).toBe("quarantined");
    });
  });

  describe("expiry and caller-owned options (review repairs)", () => {
    it("a valid put after the TTL replaces the expired artifact and serves the new payload", async () => {
      const w = await workspace({ ttlDays: 30 });
      const cache = retained();
      const env = envelope(w.docs(), "docs/a.md");
      expect(await cache.put(w.docs(), "outlines", env, { v: "old" })).toEqual({ status: "created" });
      nowMs = START + 31 * DAY;
      expect(await cache.get(w.docs(), "outlines", env.artifactId)).toEqual({ status: "miss", reason: "expired" });
      expect(await cache.put(w.docs(), "outlines", env, { v: "new" })).toEqual({ status: "created" });
      expect(await cache.get(w.docs(), "outlines", env.artifactId)).toMatchObject({ status: "hit", payload: { v: "new" } });
    });

    it("an unexpired artifact is still kept and reported as existing", async () => {
      const w = await workspace({ ttlDays: 30 });
      const cache = retained();
      const env = envelope(w.docs(), "docs/a.md");
      await cache.put(w.docs(), "outlines", env, { v: "first" });
      nowMs = START + 29 * DAY;
      expect(await cache.put(w.docs(), "outlines", env, { v: "second" })).toEqual({ status: "exists" });
      expect(await cache.get(w.docs(), "outlines", env.artifactId)).toMatchObject({ status: "hit", payload: { v: "first" } });
    });

    it("mutating the options object after construction does not change the budgets", async () => {
      const w = await workspace();
      const opts = { cache: epochCache(), root: home, now, viewBudgetBytes: 100_000, globalBudgetBytes: 100_000 };
      const cache = createRetainedCache(opts);
      const mutable = opts as { viewBudgetBytes?: number; globalBudgetBytes?: number };
      mutable.viewBudgetBytes = 0;
      mutable.globalBudgetBytes = Number.NaN;
      expect(await cache.put(w.docs(), "outlines", envelope(w.docs(), "docs/a.md"), { n: 1 })).toEqual({ status: "created" });

      const mopts = { root: home, now, pruner: createCachePruner({ root: home, now }), viewBudgetBytes: 100_000, globalBudgetBytes: 100_000 };
      const maintenance = createCacheMaintenance(mopts);
      const mm = mopts as { viewBudgetBytes?: number; globalBudgetBytes?: number };
      mm.viewBudgetBytes = 0;
      mm.globalBudgetBytes = 0;
      expect(await maintenance.plan(w.workspaceId, w.incarnationId)).toEqual({ status: "selected", evict: [] });
    });
  });
});
