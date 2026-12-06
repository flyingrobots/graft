import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, deriveWorkspaceViewId } from "../../../src/daemon/workspace-views.js";
import { OpenedResourceTable, objectOnlyReceiptFields } from "../../../src/operations/opened-resource.js";
import { ReceiptIssuer, type ReceiptRuntime } from "../../../src/daemon/receipt-envelope.js";

const WS = "ws_4ryqae2e6yt3ihteu43qq35fzu";
const DOCS = { root: "docs/", include: ["**/*"], exclude: [] };
const GRANT_ROOT = "/repo";
const VIEW_ROOT = "/repo/docs";

function setup(runtime: ReceiptRuntime = "daemon") {
  let now = 1_000_000;
  let next = 0;
  const sessions = new SessionGrantRegistry({ nowMs: () => now });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const opened = new OpenedResourceTable({ next: (kind) => `${kind}_${String(++next)}` });
  const issuer = new ReceiptIssuer({ sessions, views, opened, runtime });
  const viewId = views.define(WS, DOCS);
  const grant = (viewIds: string[]) => {
    const issued = sessions.issue({ roots: [GRANT_ROOT], ttlMs: 1000 });
    if (viewIds.length > 0) {
      capabilities.attach(issued.grantId, {
        capability: "workspace-read",
        resource: { kind: "view", ids: viewIds },
        actions: ["status"],
      });
    }
    return issued;
  };
  return { sessions, capabilities, views, opened, issuer, viewId, grant, advance: (ms: number) => { now += ms; } };
}


describe("view receipts", () => {
  it("carries scope, visibility context, runtime, grant ID and redaction", () => {
    const { issuer, viewId, views, grant } = setup();
    const g = grant([viewId]);
    const result = issuer.forView(g.credential, viewId, { operationId: "op_1", rule: "bounded-source-read" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const r = result.receipt;
    const context = views.open(g.credential, viewId);
    expect(r.schemaVersion).toBe(1);
    expect(r.receiptId).toMatch(/^rct_[a-z2-7]+$/);
    expect(r.operationId).toBe("op_1");
    expect(r.resourceScope).toEqual({ kind: "workspace-view", workspaceId: WS, workspaceViewId: viewId });
    expect(context.ok && r.visibilityContext).toEqual(context.ok ? context.visibilityContext : null);
    expect(r.policy).toEqual({ decision: "allowed", rule: "bounded-source-read", grantId: g.grantId });
    expect(r.runtime).toBe("daemon");
    expect(r.workspace).toEqual({ id: WS, root: null, rootDisclosure: "redacted" });
    expect(r.redaction).toBe("host-paths-redacted");
    expect(r.workspaceView).toEqual({ id: viewId, root: VIEW_ROOT });
    expect(r.resolution).toEqual({ kind: "workspace-view" });
  });

  it("matches the receipt redaction vector and leaks no host path", () => {
    const vectors = JSON.parse(fs.readFileSync("schemas/graft-workspace-store-slice0.vectors.json", "utf8")) as {
      receiptRedactionVectors: { output: { workspace: unknown; workspaceView: unknown }; forbiddenOutputFields: string[] }[];
    };
    const { issuer, viewId, grant } = setup();
    const g = grant([viewId]);
    const result = issuer.forView(g.credential, viewId, { operationId: "op_1", rule: "r" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(vectors.receiptRedactionVectors.length).toBeGreaterThan(0);
    for (const vector of vectors.receiptRedactionVectors) {
      expect(result.receipt.workspace).toEqual(vector.output.workspace);
      expect(result.receipt.workspaceView).toEqual({ ...(vector.output.workspaceView as object), id: viewId });
      expect(result.receipt.workspaceView?.root).toBe(VIEW_ROOT);
      const text = JSON.stringify(result.receipt);
      for (const field of vector.forbiddenOutputFields) expect(text).not.toContain(field);
    }
    const text = JSON.stringify(result.receipt);
    expect(text).not.toContain(`"${GRANT_ROOT}"`);
    expect(text).not.toContain(`${GRANT_ROOT}/.git`);
    expect(text).not.toContain(g.credential);
  });

  it("discloses the absolute authorized view root, not the parent", () => {
    const { issuer, viewId, grant } = setup();
    const g = grant([viewId]);
    const result = issuer.forView(g.credential, viewId, { operationId: "op_1", rule: "r" });
    expect(result.ok && result.receipt.workspaceView?.root).toBe(VIEW_ROOT);
    expect(result.ok && result.receipt.workspace?.root).toBeNull();
  });

  it("refuses a view receipt when the grant holds more than one root", () => {
    const { issuer, viewId, sessions, capabilities } = setup();
    const issued = sessions.issue({ roots: [GRANT_ROOT, "/other"], ttlMs: 1000 });
    capabilities.attach(issued.grantId, {
      capability: "workspace-read",
      resource: { kind: "view", ids: [viewId] },
      actions: ["status"],
    });
    expect(issuer.forView(issued.credential, viewId, { operationId: "o", rule: "r" }))
      .toEqual({ ok: false, reason: "not-granted" });
  });

  it("carries no path-bearing field beyond the contracted ones", () => {
    const { issuer, viewId, grant } = setup();
    const g = grant([viewId]);
    const result = issuer.forView(g.credential, viewId, { operationId: "op_1", rule: "r" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const pathKeys: string[] = [];
    const walk = (value: unknown, trail: string): void => {
      const authorized = (v: string) => v === VIEW_ROOT || v.startsWith(`${VIEW_ROOT}/`);
      if (typeof value === "string" && (value.startsWith("/") || value.includes("\\")) && !authorized(value)) pathKeys.push(trail);
      if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) walk(child, `${trail}.${key}`);
      }
    };
    walk(result.receipt, "receipt");
    expect(pathKeys).toEqual([]);
    expect(Object.keys(result.receipt).sort()).toEqual([
      "incarnation", "operationId", "policy", "receiptId", "redaction", "resolution",
      "resourceScope", "runtime", "schemaVersion", "visibilityContext", "workspace", "workspaceView",
    ]);
  });

  it("issues nothing from knowing the view ID alone", () => {
    const { issuer, viewId, grant } = setup();
    const none = grant([]);
    const other = grant([deriveWorkspaceViewId(WS, { ...DOCS, root: "src/" })]);
    for (const credential of ["", "guess"]) {
      expect(issuer.forView(credential, viewId, { operationId: "o", rule: "r" }).ok).toBe(false);
    }
    for (const credential of [none.credential, other.credential]) {
      expect(issuer.forView(credential, viewId, { operationId: "o", rule: "r" })).toEqual({ ok: false, reason: "not-granted" });
    }
    expect(issuer.forView(none.credential, "wv_unknownunknownunknownuu", { operationId: "o", rule: "r" }))
      .toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses a revoked or expired grant", () => {
    const { issuer, viewId, grant, sessions, advance } = setup();
    const revoked = grant([viewId]);
    sessions.revoke(revoked.grantId);
    expect(issuer.forView(revoked.credential, viewId, { operationId: "o", rule: "r" }).ok).toBe(false);
    const expiring = grant([viewId]);
    advance(2000);
    expect(issuer.forView(expiring.credential, viewId, { operationId: "o", rule: "r" }).ok).toBe(false);
  });

  it("rejects a blank operation ID or rule", () => {
    const { issuer, viewId, grant } = setup();
    const g = grant([viewId]);
    expect(() => issuer.forView(g.credential, viewId, { operationId: "", rule: "r" })).toThrow();
    expect(() => issuer.forView(g.credential, viewId, { operationId: "o", rule: "" })).toThrow();
  });
});

describe("object and resolution receipts", () => {
  it("produces an object-only receipt for the holder and no fake workspace", () => {
    const { issuer, opened, grant } = setup();
    const g = grant([]);
    const handle = opened.openObject(g.grantId, { readBytes: () => Promise.resolve(new Uint8Array()) });
    const result = issuer.forObject(g.credential, handle.objectId, { operationId: "op_o", rule: "bounded-source-read" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const r = result.receipt;
    expect(r.resourceScope).toEqual({ kind: "file-object", objectId: handle.objectId });
    expect(r.workspace).toBeNull();
    expect(r.workspaceView).toBeNull();
    expect(r.incarnation).toBeNull();
    expect(r.visibilityContext).toBeNull();
    expect(r.resolution).toEqual({ kind: "object-only-operation" });
    expect(r.policy.grantId).toBe(g.grantId);
  });

  it("gives a non-holder nothing for an object ID it learned", () => {
    const { issuer, opened, grant } = setup();
    const owner = grant([]);
    const stranger = grant([]);
    const handle = opened.openObject(owner.grantId, { readBytes: () => Promise.resolve(new Uint8Array()) });
    expect(issuer.forObject(stranger.credential, handle.objectId, { operationId: "o", rule: "r" }))
      .toEqual({ ok: false, reason: "not-granted" });
    expect(issuer.forObject(stranger.credential, "object_missing", { operationId: "o", rule: "r" }))
      .toEqual({ ok: false, reason: "not-granted" });
  });

  it("describes a scoped directory outcome without a workspace or locator", () => {
    const { issuer, grant, opened } = setup();
    const g = grant([]);
    const rootId = opened.openRoot(g.grantId, { openBeneath: () => Promise.reject(new Error("unused")) }).rootId;
    const result = issuer.forResolution(
      g.credential,
      { kind: "scoped-directory-workspace", rootId, reason: "no-repository-in-grant" },
      { operationId: "o", rule: "r" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.receipt.resourceScope).toEqual({ kind: "opened-root", rootId });
    expect(result.receipt.workspace).toBeNull();
    expect(result.receipt.resolution).toEqual({ kind: "scoped-directory-workspace", reason: "no-repository-in-grant" });
  });

  it("does not disclose a discovered locator", () => {
    const { issuer, grant, opened } = setup();
    const g = grant([]);
    const rootId = opened.openRoot(g.grantId, { openBeneath: () => Promise.reject(new Error("unused")) }).rootId;
    const result = issuer.forResolution(
      g.credential,
      { kind: "authorized-discovered-git-workspace", rootId, locator: { above: 2 } },
      { operationId: "o", rule: "r", rootId },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.stringify(result.receipt)).not.toContain("above");
    expect(result.receipt.workspace).toBeNull();
    expect(result.receipt.resolution).toEqual({ kind: "authorized-discovered-git-workspace" });
  });

  it("refuses a discovered-workspace receipt whose request names another held root", () => {
    const { issuer, grant, opened } = setup();
    const g = grant([]);
    const open = () => opened.openRoot(g.grantId, { openBeneath: () => Promise.reject(new Error("unused")) }).rootId;
    const discovered = open();
    const other = open();
    const resolution = { kind: "authorized-discovered-git-workspace", rootId: discovered, locator: { above: 1 } } as const;
    expect(issuer.forResolution(g.credential, resolution, { operationId: "o", rule: "r", rootId: other }))
      .toEqual({ ok: false, reason: "not-granted" });
    const matched = issuer.forResolution(g.credential, resolution, { operationId: "o", rule: "r", rootId: discovered });
    expect(matched.ok && matched.receipt.resourceScope).toEqual({ kind: "opened-root", rootId: discovered });
  });

  it("refuses a discovered-workspace receipt that names no opened root", () => {
    const { issuer, grant } = setup();
    const g = grant([]);
    expect(issuer.forResolution(
      g.credential,
      { kind: "authorized-discovered-git-workspace", rootId: "root_missing", locator: { above: 1 } },
      { operationId: "o", rule: "r" },
    )).toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses an object-only resolution naming an object the grant does not hold", () => {
    const { issuer, grant, opened } = setup();
    const g = grant([]);
    const stranger = grant([]);
    const read = { readBytes: () => Promise.resolve(new Uint8Array()) };
    const mine = opened.openObject(g.grantId, read);
    const theirs = opened.openObject(stranger.grantId, read);
    const req = { operationId: "o", rule: "r" };
    const res = (h: typeof mine) => issuer.forResolution(g.credential,
      { kind: "object-only-operation", receipt: objectOnlyReceiptFields(h) }, req);
    expect(res(mine).ok).toBe(true);
    expect(res(theirs)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("gives the same not-granted for an unheld, foreign or unknown opened root", () => {
    const { issuer, grant, opened } = setup();
    const g = grant([]);
    const stranger = grant([]);
    const foreign = opened.openRoot(stranger.grantId, { openBeneath: () => Promise.reject(new Error("unused")) }).rootId;
    const object = opened.openObject(g.grantId, { readBytes: () => Promise.resolve(new Uint8Array()) }).objectId;
    const req = { operationId: "o", rule: "r" };
    for (const rootId of [foreign, "root_missing", object]) {
      expect(issuer.forResolution(g.credential,
        { kind: "scoped-directory-workspace", rootId, reason: "no-repository-in-grant" }, req)).toEqual({ ok: false, reason: "not-granted" });
      expect(issuer.forResolution(g.credential,
        { kind: "authorized-discovered-git-workspace", rootId, locator: { above: 1 } }, { ...req, rootId }))
        .toEqual({ ok: false, reason: "not-granted" });
    }
  });

  it("discloses only the declared workspace ID for a host declaration", () => {
    const { issuer, grant } = setup();
    const g = grant([]);
    const result = issuer.forResolution(
      g.credential,
      { kind: "host-declared-workspace", workspaceId: WS },
      { operationId: "o", rule: "r" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.receipt.workspace).toEqual({ id: WS, root: null, rootDisclosure: "redacted" });
  });

  it("refuses an unauthenticated resolution receipt", () => {
    const { issuer } = setup();
    expect(issuer.forResolution(
      "nope",
      { kind: "host-declared-workspace", workspaceId: WS },
      { operationId: "o", rule: "r" },
    ).ok).toBe(false);
  });
});

describe("receipt identity under concurrency and restart", () => {
  it("issues unique unguessable IDs and per-grant contexts concurrently", async () => {
    const { issuer, viewId, grant } = setup();
    const grants = Array.from({ length: 20 }, () => grant([viewId]));
    const receipts = await Promise.all(grants.flatMap((g) => [0, 1, 2].map((i) =>
      Promise.resolve().then(() => issuer.forView(g.credential, viewId, { operationId: `op_${String(i)}`, rule: "r" })))));
    const ok = receipts.flatMap((r) => (r.ok ? [r.receipt] : []));
    expect(ok).toHaveLength(60);
    expect(new Set(ok.map((r) => r.receiptId)).size).toBe(60);
    expect(new Set(ok.map((r) => r.policy.grantId)).size).toBe(20);
    expect(new Set(ok.map((r) => r.resourceScope.kind === "workspace-view" ? r.resourceScope.workspaceViewId : "")).size).toBe(1);
  });

  it("reproduces the same receipt after a restart except for its ID", () => {
    const first = setup("in-process-fallback");
    const second = setup("in-process-fallback");
    const a = first.issuer.forView(first.grant([first.viewId]).credential, first.viewId, { operationId: "o", rule: "r" });
    const g2 = second.grant([second.viewId]);
    const b = second.issuer.forView(g2.credential, second.viewId, { operationId: "o", rule: "r" });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.receipt.receiptId).not.toBe(b.receipt.receiptId);
    expect(a.receipt.runtime).toBe("in-process-fallback");
    expect(a.receipt.resourceScope).toEqual(b.receipt.resourceScope);
    expect(a.receipt.workspaceView).toEqual(b.receipt.workspaceView);
    expect(a.receipt.visibilityContext?.scopeDigest).toBe(b.receipt.visibilityContext?.scopeDigest);
  });
});

describe("view receipts under a multi-root grant", () => {
  const multi = () => {
    const s = setup();
    const issued = s.sessions.issue({ roots: ["/repo", "/other"], ttlMs: 1000 });
    s.capabilities.attach(issued.grantId, {
      capability: "workspace-read",
      resource: { kind: "view", ids: [s.viewId] },
      actions: ["status"],
    });
    return { ...s, issued };
  };

  it("fails closed without a named grant root", () => {
    const { issuer, viewId, issued } = multi();
    expect(issuer.forView(issued.credential, viewId, { operationId: "op", rule: "r" })).toEqual({ ok: false, reason: "not-granted" });
  });

  it("uses the named grant root when the grant holds it and refuses one it does not", () => {
    const { issuer, viewId, issued } = multi();
    const named = issuer.forView(issued.credential, viewId, { operationId: "op", rule: "r", grantRoot: "/other" });
    expect(named.ok && named.receipt.workspaceView).toEqual({ id: viewId, root: "/other/docs" });
    expect(issuer.forView(issued.credential, viewId, { operationId: "op", rule: "r", grantRoot: "/elsewhere" }))
      .toEqual({ ok: false, reason: "not-granted" });
  });
});
