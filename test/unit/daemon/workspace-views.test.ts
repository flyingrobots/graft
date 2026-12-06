import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, deriveWorkspaceViewId } from "../../../src/daemon/workspace-views.js";

const WS = "ws_4ryqae2e6yt3ihteu43qq35fzu";
const DOCS = { root: "docs/", include: ["**/*"], exclude: [] };

function setup() {
  let now = 1_000_000;
  const sessions = new SessionGrantRegistry({ nowMs: () => now });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const grant = (viewIds: string[], actions: string[] = ["status"]) => {
    const issued = sessions.issue({ roots: ["/work/docs"], ttlMs: 1000 });
    if (viewIds.length > 0) {
      capabilities.attach(issued.grantId, { capability: "workspace-read", resource: { kind: "view", ids: viewIds }, actions });
    }
    return issued;
  };
  return { sessions, capabilities, views, grant, advance: (ms: number) => { now += ms; } };
}

describe("stable workspace view identity", () => {
  it("matches the contract vector and ignores rule order and duplicates", () => {
    const vectors = JSON.parse(fs.readFileSync("schemas/graft-workspace-store-slice0.vectors.json", "utf8")) as {
      stableViewVectors: { canonicalPreimage: [string, number, string, typeof DOCS]; expectedId: string }[];
    };
    for (const vector of vectors.stableViewVectors) {
      expect(deriveWorkspaceViewId(vector.canonicalPreimage[2], vector.canonicalPreimage[3])).toBe(vector.expectedId);
    }
    const a = deriveWorkspaceViewId(WS, { root: "docs/", include: ["b/**", "a/**", "a/**"], exclude: [] });
    expect(deriveWorkspaceViewId(WS, { root: "docs", include: ["a/**", "b/**"], exclude: [] })).toBe(a);
  });

  it("differs by workspace, root, include and exclude", () => {
    const ids = new Set([
      deriveWorkspaceViewId(WS, DOCS),
      deriveWorkspaceViewId("ws_aaaaaaaaaaaaaaaaaaaaaaaaaa", DOCS),
      deriveWorkspaceViewId(WS, { ...DOCS, root: "doc/" }),
      deriveWorkspaceViewId(WS, { ...DOCS, include: ["**"] }),
      deriveWorkspaceViewId(WS, { ...DOCS, exclude: ["x/**"] }),
    ]);
    expect(ids.size).toBe(5);
  });

  it("rejects a malformed workspace ID or an unsafe scope", () => {
    expect(() => deriveWorkspaceViewId("wv_4ryqae2e6yt3ihteu43qq35fzu", DOCS)).toThrow();
    expect(() => deriveWorkspaceViewId("nope", DOCS)).toThrow();
    expect(() => deriveWorkspaceViewId(WS, { ...DOCS, root: "../x/" })).toThrow();
    expect(() => deriveWorkspaceViewId(WS, { ...DOCS, include: [] })).toThrow();
  });
});

describe("workspace view access", () => {
  it("grants nothing from knowing the view ID", () => {
    const { views, grant } = setup();
    const viewId = views.define(WS, DOCS);
    const none = grant([]);
    const other = grant([deriveWorkspaceViewId(WS, { ...DOCS, root: "src/" })]);
    for (const credential of ["", "guess", none.credential, other.credential]) {
      expect(views.open(credential, viewId)).toMatchObject({ ok: false });
    }
    expect(views.open(none.credential, "wv_unknownunknownunknownuu")).toEqual(views.open(none.credential, viewId));
  });

  it("requires the status action, not just any capability", () => {
    const { views, grant } = setup();
    const viewId = views.define(WS, DOCS);
    const explainOnly = grant([viewId], ["explain"]);
    expect(views.open(explainOnly.credential, viewId).ok).toBe(false);
  });

  it("keeps the view ID constant while grant, epoch and policy vary in visibilityContext", () => {
    const { views, grant, sessions } = setup();
    const viewId = views.define(WS, DOCS);
    const first = grant([viewId]);
    const second = grant([viewId]);
    views.setPolicy({ mode: "a" });
    const a = views.open(first.credential, viewId);
    const b = views.open(second.credential, viewId);
    views.setPolicy({ mode: "b" });
    const c = views.open(first.credential, viewId);
    if (!a.ok || !b.ok || !c.ok) throw new Error("expected grants");
    expect(new Set([a.viewId, b.viewId, c.viewId])).toEqual(new Set([viewId]));
    expect(a.visibilityContext.grantId).toBe(first.grantId);
    expect(a.visibilityContext.grantEpoch).toBe(sessions.epochOf(first.grantId));
    expect(a.visibilityContext.grantId).not.toBe(b.visibilityContext.grantId);
    expect(a.visibilityContext.scopeDigest).toBe(b.visibilityContext.scopeDigest);
    expect(a.visibilityContext.policyDigest).not.toBe(c.visibilityContext.policyDigest);
    expect(a.visibilityContext.scopeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("does not let a docs-only view grant reach the parent workspace", () => {
    const { views, grant, capabilities } = setup();
    const viewId = views.define(WS, DOCS);
    const docs = grant([viewId]);
    const opened = views.open(docs.credential, viewId);
    expect(opened.ok).toBe(true);
    expect(JSON.stringify(opened)).not.toContain(WS);
    expect(capabilities.authorize(docs.credential, { capability: "workspace-read", action: "status", resources: [{ kind: "workspace", id: WS }] }).ok).toBe(false);
  });

  it("defines idempotently and refuses a bad definition", () => {
    const { views } = setup();
    expect(views.define(WS, DOCS)).toBe(views.define(WS, { ...DOCS, root: "docs" }));
    expect(() => views.define(WS, { ...DOCS, root: "/abs/" })).toThrow();
  });
});

describe("visibilityContext currency", () => {
  it("is current for a live grant and stale after revoke, expiry or narrowing", () => {
    const { views, grant, sessions, advance } = setup();
    const viewId = views.define(WS, DOCS);
    const live = grant([viewId]);
    const opened = views.open(live.credential, viewId);
    if (!opened.ok) throw new Error("expected grant");
    expect(views.isCurrent(live.credential, viewId, opened.visibilityContext)).toBe(true);
    expect(views.isCurrent(live.credential, viewId, { ...opened.visibilityContext, grantEpoch: 99 })).toBe(false);
    expect(views.isCurrent(live.credential, viewId, { ...opened.visibilityContext, scopeDigest: "sha256:" + "0".repeat(64) })).toBe(false);
    views.setPolicy({ changed: true });
    expect(views.isCurrent(live.credential, viewId, opened.visibilityContext)).toBe(false);

    const other = grant([viewId]);
    const ctx = views.open(other.credential, viewId);
    if (!ctx.ok) throw new Error("expected grant");
    expect(views.isCurrent(live.credential, viewId, ctx.visibilityContext)).toBe(false);
    sessions.revoke(other.grantId);
    expect(views.isCurrent(other.credential, viewId, ctx.visibilityContext)).toBe(false);

    const late = grant([viewId]);
    const lateCtx = views.open(late.credential, viewId);
    if (!lateCtx.ok) throw new Error("expected grant");
    advance(2000);
    expect(views.isCurrent(late.credential, viewId, lateCtx.visibilityContext)).toBe(false);
  });

  it("rejects malformed contexts without throwing", () => {
    const { views, grant } = setup();
    const viewId = views.define(WS, DOCS);
    const live = grant([viewId]);
    for (const bad of [null, undefined, 3, {}, { grantId: 1 }, []]) {
      expect(views.isCurrent(live.credential, viewId, bad)).toBe(false);
    }
  });
});

describe("restart and concurrency", () => {
  it("derives the same ID after a restart, and old contexts need a live grant", () => {
    const before = setup();
    const viewId = before.views.define(WS, DOCS);
    const issued = before.grant([viewId]);
    const opened = before.views.open(issued.credential, viewId);
    if (!opened.ok) throw new Error("expected grant");

    const after = setup();
    expect(after.views.define(WS, DOCS)).toBe(viewId);
    expect(after.views.open(issued.credential, viewId).ok).toBe(false);
    expect(after.views.isCurrent(issued.credential, viewId, opened.visibilityContext)).toBe(false);
    const fresh = after.grant([viewId]);
    expect(after.views.open(fresh.credential, viewId).ok).toBe(true);
  });

  it("serves concurrent opens from many grants with one ID and per-grant contexts", async () => {
    const { views, grant, sessions } = setup();
    const viewId = views.define(WS, DOCS);
    const issued = Array.from({ length: 20 }, () => grant([viewId]));
    const denied = grant([]);
    const results = await Promise.all([
      ...issued.map((g) => Promise.resolve().then(() => views.open(g.credential, viewId))),
      ...Array.from({ length: 5 }, () => Promise.resolve().then(() => views.open(denied.credential, viewId))),
      Promise.resolve().then(() => sessions.revoke(issued[0]?.grantId ?? "")),
    ]);
    const opens = results.slice(0, 20) as ReturnType<typeof views.open>[];
    const grantIds = new Set<string>();
    for (const r of opens) {
      if (r.ok) {
        expect(r.viewId).toBe(viewId);
        grantIds.add(r.visibilityContext.grantId);
      }
    }
    expect(grantIds.size).toBeGreaterThanOrEqual(19);
    for (const r of results.slice(20, 25)) expect(r).toMatchObject({ ok: false });
  });
});
