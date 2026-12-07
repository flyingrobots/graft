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
import { createRetainedCache } from "../../../src/cache/cache-retention.js";
import { assertCacheInspectionShape, createCacheInspector } from "../../../src/cache/cache-inspection.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { createWorkspaceRecordRegistry } from "../../../src/mcp/workspace-record-registry.js";

const START = Date.parse("2026-12-06T00:00:00.000Z");
const DAY = 86_400_000;
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;
const SECRET_PATH = "docs/secret-plan-name.md";

describe("cache inspection (G4.9)", () => {
  let tmp: string;
  let home: string;
  let nowMs: number;
  let onNow: (() => void) | undefined;
  const now = () => {
    onNow?.();
    return new Date(nowMs);
  };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g49-")));
    home = path.join(tmp, "home");
    nowMs = START;
    onNow = undefined;
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function world() {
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
      retention: { cachePolicy: "derived-content", workspaceBudgetBytes: 1_000_000, ttlDays: 30 },
    });
    const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
    const capabilities = new ResourceCapabilityStore(sessions);
    const views = new WorkspaceViewRegistry(sessions, capabilities);
    const docsView = views.define(workspaceId, { root: "docs/", include: ["**/*"], exclude: [] });
    const srcView = views.define(workspaceId, { root: "src/", include: ["**/*"], exclude: [] });
    const grant = (resource: { kind: string; ids: string[] }) => {
      const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
      capabilities.attach(g.grantId, { capability: "workspace-read", resource, actions: ["status"] });
      return g;
    };
    const docsGrant = grant({ kind: "view", ids: [docsView] });
    const adminGrant = grant({ kind: "workspace", ids: [workspaceId] });
    const open = (credential: string, viewId: string): VisibilityContext => {
      const r = views.open(credential, viewId);
      if (!r.ok) throw new Error("open failed");
      return r.visibilityContext;
    };
    const docsCtx = open(docsGrant.credential, docsView);
    // The workspace holder also holds the src view so it can produce src artifacts.
    capabilities.attach(adminGrant.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [srcView] }, actions: ["status"] });
    const srcCtx = open(adminGrant.credential, srcView);
    const ctx = (viewId: string, c: VisibilityContext, epoch = 0): ExpectedArtifactContext => ({
      workspaceId, incarnationId, workspaceViewId: viewId,
      visibilityContext: { ...c, grantEpoch: epoch }, transform: TRANSFORM,
    });
    const inspector = (extra: { viewBudgetBytes?: number; isExcluded?: (p: string) => boolean } = {}) =>
      createCacheInspector({ root: home, now, capabilities, views, ...extra });
    return {
      workspaceId, incarnationId, docsView, srcView, sessions, capabilities, views, docsGrant, adminGrant, inspector,
      docs: (e = 0) => ctx(docsView, docsCtx, e), src: (e = 0) => ctx(srcView, srcCtx, e),
    };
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
  const retained = () => createRetainedCache({ cache: epochCache(), root: home, now });

  function snapshotTree(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? snapshotTree(p) : [`${p}\0${fs.readFileSync(p, "utf8")}`];
    }).sort();
  }

  async function seeded() {
    const w = await world();
    const cache = retained();
    await cache.put(w.docs(), "outlines", envelope(w.docs(), SECRET_PATH), { a: 1 });
    await cache.put(w.docs(), "maps", envelope(w.docs(), "docs/b.md"), { b: 2 });
    await cache.put(w.src(), "outlines", envelope(w.src(), "src/hidden-module.ts"), { c: 3 });
    return w;
  }

  it("a docs-only view grant inspects its own view and sees nothing of a sibling view", async () => {
    const w = await seeded();
    const result = await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    assertCacheInspectionShape(result);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected view result");
    expect(result.artifacts).toHaveLength(2);
    expect(result.artifacts.every((a) => a.state === "servable")).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toContain(w.srcView);
    expect(text).not.toContain("hidden-module");
    expect(text).not.toContain(SECRET_PATH);
    expect(text).not.toContain("sha256");
  });

  it("a docs-only view grant cannot inspect the workspace or the source view even though the facts exist", async () => {
    const w = await seeded();
    const i = w.inspector();
    const asWorkspace = await i.inspectWorkspace(w.docsGrant.credential, w.workspaceId, w.incarnationId);
    const asSrc = await i.inspectView(w.docsGrant.credential, w.srcView, w.incarnationId);
    const unknown = await i.inspectView(w.docsGrant.credential, generateTypedId("view"), w.incarnationId);
    expect(asWorkspace).toEqual({ ok: false, reason: "not-granted" });
    expect(asSrc).toEqual({ ok: false, reason: "not-granted" });
    expect(unknown).toEqual(asSrc);
  });

  it("workspace authority sees per-view summaries and workspace usage", async () => {
    const w = await seeded();
    const result = await w.inspector().inspectWorkspace(w.adminGrant.credential, w.workspaceId, w.incarnationId);
    assertCacheInspectionShape(result);
    if (!result.ok) throw new Error("expected workspace result");
    const byView = Object.fromEntries(result.views.map((v) => [v.viewId, v.artifactCount]));
    expect(byView).toEqual({ [w.docsView]: 2, [w.srcView]: 1 });
    expect(result.usage.bytes).toBe(result.views.reduce((n, v) => n + v.bytes, 0));
    expect(result.usage.budgetBytes).toBe(1_000_000);
  });

  it("a view result carries no workspace total or sibling count", async () => {
    const w = await seeded();
    const result = await w.inspector({ viewBudgetBytes: 5000 }).inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    if (!result.ok) throw new Error("expected view result");
    expect(Object.keys(result).sort()).toEqual(["artifacts", "ok", "scope", "usage", "viewId"]);
    expect(result.usage.budgetBytes).toBe(5000);
    expect(result.usage.bytes).toBe(result.artifacts.reduce((n, a) => n + a.bytes, 0));
  });

  it("reports expired, below-floor and excluded artifacts by state", async () => {
    const w = await seeded();
    const i = w.inspector({ isExcluded: (p) => p === SECRET_PATH });
    const before = await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    if (!before.ok) throw new Error("expected view result");
    expect(before.artifacts.map((a) => a.state).sort()).toEqual(["excluded-input", "servable"]);
    await epochCache().raiseFloor({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView }, 1);
    const floored = await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    if (!floored.ok) throw new Error("expected view result");
    expect(floored.artifacts.map((a) => a.state).sort()).toEqual(["excluded-input", "stale-epoch"]);
    nowMs += 31 * DAY;
    const aged = await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    if (!aged.ok) throw new Error("expected view result");
    expect(aged.artifacts.map((a) => a.state).sort()).toEqual(["stale-epoch", "stale-epoch"]);
  });

  it("an expired artifact that is not below the floor reports expired", async () => {
    const w = await seeded();
    nowMs += 31 * DAY;
    const result = await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    if (!result.ok) throw new Error("expected view result");
    expect(result.artifacts.map((a) => a.state)).toEqual(["expired", "expired"]);
  });

  it("a grant revoked while the scan is in flight discloses nothing", async () => {
    const w = await seeded();
    let calls = 0;
    onNow = () => {
      calls += 1;
      if (calls === 1) w.sessions.revoke(w.docsGrant.grantId);
    };
    const result = await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    expect(calls).toBeGreaterThan(0);
    expect(result).toEqual({ ok: false, reason: "revoked" });
  });

  it("a workspace grant revoked while the scan is in flight discloses nothing", async () => {
    const w = await seeded();
    let calls = 0;
    const seam = {
      authorize: (credential: string, request: Parameters<ResourceCapabilityStore["authorize"]>[1]) => {
        const result = w.capabilities.authorize(credential, request);
        calls += 1;
        // Revoke after the first (pre-scan) authorization succeeded, before the post-scan re-check.
        if (calls === 1) w.sessions.revoke(w.adminGrant.grantId);
        return result;
      },
    };
    const result = await createCacheInspector({ root: home, now, capabilities: seam as unknown as ResourceCapabilityStore, views: w.views })
      .inspectWorkspace(w.adminGrant.credential, w.workspaceId, w.incarnationId);
    expect(calls).toBe(2);
    expect(result).toEqual({ ok: false, reason: "revoked" });
  });

  it("a view grant replaced mid-scan with the same epoch and scope is refused", async () => {
    const w = await seeded();
    let calls = 0;
    const seam = {
      describe: (credential: string, viewId: string) => {
        const r = w.views.describe(credential, viewId);
        calls += 1;
        if (calls === 2 && r.ok) {
          return { ...r, visibilityContext: { ...r.visibilityContext, grantId: "grant_replacement" } };
        }
        return r;
      },
    };
    const result = await createCacheInspector({ root: home, now, capabilities: w.capabilities, views: seam as unknown as WorkspaceViewRegistry })
      .inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    expect(calls).toBe(2);
    expect(result).toEqual({ ok: false, reason: "not-granted" });
  });

  it("fails closed on a quarantined floor and refuses an unattachable incarnation", async () => {
    const w = await seeded();
    const floor = { workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView };
    await epochCache().raiseFloor(floor, 1);
    const store = createRecordStore({ root: home });
    const floorPath = `workspaces/${w.workspaceId}/incarnations/${w.incarnationId}/cache/epoch-floors/${w.docsView}.json`;
    const present = fs.existsSync(path.join(home, floorPath));
    if (present) await store.quarantine(floorPath, "test");
    const result = await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    expect(present).toBe(true);
    expect(result).toEqual({ ok: false, reason: "quarantined" });
    const other = await w.inspector().inspectView(w.docsGrant.credential, w.docsView, generateTypedId("incarnation"));
    expect(other).toEqual({ ok: false, reason: "incarnation-not-attachable" });
  });

  it("rejects malformed identifiers before any lookup", async () => {
    const w = await seeded();
    const i = w.inspector();
    expect(await i.inspectView(w.docsGrant.credential, "not-a-view", w.incarnationId)).toEqual({ ok: false, reason: "invalid-request" });
    expect(await i.inspectWorkspace(w.adminGrant.credential, w.workspaceId, "nope")).toEqual({ ok: false, reason: "invalid-request" });
    expect(await i.inspectView("bogus", w.docsView, w.incarnationId)).toMatchObject({ ok: false });
  });

  it("leaves the store byte-identical", async () => {
    const w = await seeded();
    const before = snapshotTree(home);
    const i = w.inspector();
    await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    await i.inspectWorkspace(w.adminGrant.credential, w.workspaceId, w.incarnationId);
    expect(snapshotTree(home)).toEqual(before);
  });

  const corrupt = (file: string): void => {
    fs.writeFileSync(file, "{ not json", { mode: 0o600 });
  };
  function srcArtifactFile(w: { workspaceId: string; incarnationId: string; srcView: string }): string {
    const dir = path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId, "cache", "outlines");
    const hit = fs.readdirSync(dir).map((n) => path.join(dir, n)).find((f) => fs.readFileSync(f, "utf8").includes(w.srcView));
    if (hit === undefined) throw new Error("src artifact not found");
    return hit;
  }

  it("inspection over a corrupt sibling-view artifact leaves it in place and does not leak it", async () => {
    const w = await seeded();
    corrupt(srcArtifactFile(w));
    const before = snapshotTree(home);
    const i = w.inspector();
    const view = await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId);
    const ws = await i.inspectWorkspace(w.adminGrant.credential, w.workspaceId, w.incarnationId);
    expect(snapshotTree(home)).toEqual(before);
    if (!view.ok) throw new Error("expected view result");
    expect(view.artifacts).toHaveLength(2);
    expect(JSON.stringify(view)).not.toContain(w.srcView);
    if (!ws.ok) throw new Error("expected workspace result");
    expect(ws.views.map((v) => v.viewId)).toEqual([w.docsView]);
  });

  it("a corrupt metadata record or floor fails closed without being moved", async () => {
    const w = await seeded();
    await epochCache().raiseFloor({ workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView }, 1);
    corrupt(path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId, "cache", "epoch-floors", `${w.docsView}.json`));
    const before = snapshotTree(home);
    expect(await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId)).toEqual({ ok: false, reason: "quarantined" });
    expect(snapshotTree(home)).toEqual(before);
    corrupt(path.join(home, "workspaces", w.workspaceId, "metadata.json"));
    const mid = snapshotTree(home);
    expect(await w.inspector().inspectWorkspace(w.adminGrant.credential, w.workspaceId, w.incarnationId)).toEqual({ ok: false, reason: "quarantined" });
    expect(snapshotTree(home)).toEqual(mid);
    corrupt(path.join(home, "workspaces", w.workspaceId, "incarnations", w.incarnationId, "metadata.json"));
    const last = snapshotTree(home);
    expect(await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId))
      .toEqual({ ok: false, reason: "incarnation-not-attachable" });
    expect(snapshotTree(home)).toEqual(last);
  });

  it("an empty view fails closed on a quarantined floor and succeeds on a healthy or absent one", async () => {
    const w = await world();
    const i = w.inspector();
    expect(await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId)).toMatchObject({ ok: true, artifacts: [] });
    const floor = { workspaceId: w.workspaceId, incarnationId: w.incarnationId, workspaceViewId: w.docsView };
    await epochCache().raiseFloor(floor, 1);
    expect(await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId)).toMatchObject({ ok: true, artifacts: [] });
    await createRecordStore({ root: home })
      .quarantine(`workspaces/${w.workspaceId}/incarnations/${w.incarnationId}/cache/epoch-floors/${w.docsView}.json`, "test");
    expect(await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId)).toEqual({ ok: false, reason: "quarantined" });
  });

  it("a view grant revoked during the gather learns no store refusal", async () => {
    const w = await seeded();
    corrupt(path.join(home, "workspaces", w.workspaceId, "metadata.json"));
    let calls = 0;
    const seam = {
      describe: (credential: string, viewId: string) => {
        const r = w.views.describe(credential, viewId);
        calls += 1;
        if (calls === 1) w.sessions.revoke(w.docsGrant.grantId);
        return r;
      },
    };
    const i = createCacheInspector({ root: home, now, capabilities: w.capabilities, views: seam as unknown as WorkspaceViewRegistry });
    expect(await i.inspectView(w.docsGrant.credential, w.docsView, w.incarnationId)).toEqual({ ok: false, reason: "revoked" });
    calls = 0;
    expect(await i.inspectView(w.docsGrant.credential, w.docsView, generateTypedId("incarnation"))).toEqual({ ok: false, reason: "revoked" });
  });

  it("a workspace grant revoked during the gather learns no store refusal", async () => {
    const w = await seeded();
    corrupt(path.join(home, "workspaces", w.workspaceId, "metadata.json"));
    let calls = 0;
    const seam = {
      authorize: (credential: string, request: Parameters<ResourceCapabilityStore["authorize"]>[1]) => {
        const result = w.capabilities.authorize(credential, request);
        calls += 1;
        if (calls === 1) w.sessions.revoke(w.adminGrant.grantId);
        return result;
      },
    };
    const result = await createCacheInspector({ root: home, now, capabilities: seam as unknown as ResourceCapabilityStore, views: w.views })
      .inspectWorkspace(w.adminGrant.credential, w.workspaceId, w.incarnationId);
    expect(result).toEqual({ ok: false, reason: "revoked" });
  });

  it("an active grant still receives the storage refusal", async () => {
    const w = await seeded();
    corrupt(path.join(home, "workspaces", w.workspaceId, "metadata.json"));
    expect(await w.inspector().inspectView(w.docsGrant.credential, w.docsView, w.incarnationId)).toEqual({ ok: false, reason: "quarantined" });
  });

  it("the closed-shape check requires ok to be exactly true for a success shape", () => {
    for (const ok of ["yes", 1, undefined]) {
      expect(() => { assertCacheInspectionShape({ ok, scope: "view", viewId: "v", artifacts: [], usage: { bytes: 0, budgetBytes: null } }); }).toThrow();
      expect(() => { assertCacheInspectionShape({ ok, scope: "workspace", workspaceId: "w", views: [], usage: { bytes: 0, budgetBytes: 0 } }); }).toThrow();
    }
    expect(() => { assertCacheInspectionShape({ ok: true, scope: "view", viewId: "v", artifacts: [], usage: { bytes: 0, budgetBytes: null } }); }).not.toThrow();
  });

  it("the closed-shape check rejects an unknown or inherited field", () => {
    const bad = { ok: true, scope: "view", viewId: "v", artifacts: [], usage: { bytes: 0, budgetBytes: null }, extra: 1 };
    expect(() => { assertCacheInspectionShape(bad); }).toThrow();
    const inherited = Object.create({ ok: false }) as object;
    expect(() => { assertCacheInspectionShape(inherited); }).toThrow();
  });
});
