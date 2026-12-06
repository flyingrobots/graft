import { describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import {
  ControlPlaneDisclosure,
  ResourceDirectory,
  assertDisclosureShape,
} from "../../../src/daemon/control-plane-disclosure.js";

const WS = "ws_4ryqae2e6yt3ihteu43qq35fzu";
const WS2 = "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const DOCS = { root: "docs/", include: ["**/*"], exclude: [] };
const SRC = { root: "src/", include: ["**/*"], exclude: [] };
const PARENT_ROOT = "/Users/someone/parent-repo";

function setup() {
  let now = 1_000_000;
  const sessions = new SessionGrantRegistry({ nowMs: () => now });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const directory = new ResourceDirectory();
  const docsView = views.define(WS, DOCS);
  const srcView = views.define(WS, SRC);
  directory.add({ kind: "workspace", id: WS });
  directory.add({ kind: "workspace", id: WS2 });
  directory.add({ kind: "view", id: docsView });
  directory.add({ kind: "view", id: srcView });
  directory.add({ kind: "history-binding", id: "hb_docs" });
  const disclosure = new ControlPlaneDisclosure({ sessions, capabilities, views, directory });
  const grant = (caps: unknown[]) => {
    const issued = sessions.issue({ roots: [`${PARENT_ROOT}/docs`], ttlMs: 1000 });
    for (const cap of caps) expect(capabilities.attach(issued.grantId, cap)).toEqual({ ok: true });
    return issued;
  };
  const read = (kind: string, ids: string[]) => ({
    capability: "workspace-read", resource: { kind, ids }, actions: ["status"],
  });
  const lister = (kind: string, ids: string[]) => ({
    capability: "registry-list", resource: { kind, ids }, actions: ["list"],
  });
  return {
    sessions, capabilities, views, directory, disclosure, grant, WS2, read, lister, docsView, srcView,
    advance: (ms: number) => { now += ms; },
  };
}

describe("scoped status", () => {
  it("gives a docs-only view grant redacted status with no parent root", () => {
    const { disclosure, grant, read, docsView } = setup();
    const { credential } = grant([read("view", [docsView])]);
    const result = disclosure.status(credential, { kind: "view", id: docsView });
    assertDisclosureShape(result);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toMatchObject({
      kind: "view", id: docsView, workspaceId: WS, root: null, rootDisclosure: "redacted",
    });
    expect(JSON.stringify(result)).not.toContain("parent-repo");
  });

  it("refuses the parent workspace, sibling views and bindings to a view grant", () => {
    const { disclosure, grant, read, docsView, srcView } = setup();
    const { credential } = grant([read("view", [docsView])]);
    for (const resource of [
      { kind: "workspace", id: WS },
      { kind: "view", id: srcView },
      { kind: "history-binding", id: "hb_docs" },
    ]) {
      expect(disclosure.status(credential, resource)).toEqual({ ok: false, reason: "not-granted" });
    }
  });

  it("has no status for the registry itself", () => {
    const { disclosure, grant } = setup();
    const admin = grant([{ capability: "registry-admin", resource: { kind: "registry" } }]);
    expect(disclosure.status(admin.credential, { kind: "registry" })).toEqual({ ok: false, reason: "invalid-request" });
  });

  it("makes unknown and not-granted indistinguishable", () => {
    const { disclosure, grant, read, docsView } = setup();
    const { credential } = grant([read("view", [docsView])]);
    const unknown = disclosure.status(credential, { kind: "view", id: "wv_aaaaaaaaaaaaaaaaaaaaaaaaaa" });
    const hidden = disclosure.status(grant([]).credential, { kind: "view", id: docsView });
    expect(unknown).toEqual({ ok: false, reason: "not-granted" });
    expect(hidden).toEqual(unknown);
  });

  it("gives workspace status without a root even to a workspace grant", () => {
    const { disclosure, grant, read } = setup();
    const { credential } = grant([read("workspace", [WS])]);
    const result = disclosure.status(credential, { kind: "workspace", id: WS });
    assertDisclosureShape(result);
    expect(result).toEqual({
      ok: true,
      status: { kind: "workspace", id: WS, root: null, rootDisclosure: "redacted" },
    });
  });

  it("gives a binding grant only the binding", () => {
    const { disclosure, grant, read } = setup();
    const { credential } = grant([read("history-binding", ["hb_docs"])]);
    const result = disclosure.status(credential, { kind: "history-binding", id: "hb_docs" });
    assertDisclosureShape(result);
    expect(result).toEqual({ ok: true, status: { kind: "history-binding", id: "hb_docs" } });
  });

  it("refuses unauthenticated callers and a granted ID that is not in the directory", () => {
    const { disclosure, grant, read } = setup();
    expect(disclosure.status("nope", { kind: "workspace", id: WS })).toEqual({ ok: false, reason: "unknown" });
    const { credential } = grant([read("history-binding", ["hb_ghost"])]);
    expect(disclosure.status(credential, { kind: "history-binding", id: "hb_ghost" }))
      .toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses a granted view the directory does not list", () => {
    const { disclosure, grant, read, views } = setup();
    const unlisted = views.define(WS, { root: "other/", include: ["**/*"], exclude: [] });
    const { credential } = grant([read("view", [unlisted])]);
    expect(disclosure.status(credential, { kind: "view", id: unlisted })).toEqual({ ok: false, reason: "not-granted" });
  });

  it("rejects malformed requests", () => {
    const { disclosure, grant, read, docsView } = setup();
    const { credential } = grant([read("view", [docsView])]);
    for (const bad of [null, "x", { kind: "view" }, { kind: "view", id: docsView, extra: 1 }, { kind: "nope", id: "a" }]) {
      expect(disclosure.status(credential, bad)).toEqual({ ok: false, reason: "invalid-request" });
    }
  });

  it("loses disclosure when the grant is revoked or expires", () => {
    const { disclosure, grant, read, docsView, sessions, advance } = setup();
    const a = grant([read("view", [docsView])]);
    const b = grant([read("view", [docsView])]);
    sessions.revoke(a.grantId);
    expect(disclosure.status(a.credential, { kind: "view", id: docsView })).toEqual({ ok: false, reason: "revoked" });
    advance(2000);
    expect(disclosure.status(b.credential, { kind: "view", id: docsView })).toEqual({ ok: false, reason: "expired" });
  });
});

describe("scoped list", () => {
  it("lists only covered resources, as id-only entries with no counts", () => {
    const { disclosure, grant, lister } = setup();
    const { credential } = grant([lister("workspace", [WS])]);
    const result = disclosure.list(credential);
    assertDisclosureShape(result);
    expect(result).toEqual({ ok: true, resources: [{ kind: "workspace", id: WS }] });
    expect(JSON.stringify(result)).not.toMatch(/total|omitted|hidden|count|parent-repo|wv_/i);
  });

  it("lists nothing for a workspace-read grant alone or a grant-less session", () => {
    const { disclosure, grant, read, docsView } = setup();
    expect(disclosure.list(grant([read("view", [docsView])]).credential)).toEqual({ ok: true, resources: [] });
    expect(disclosure.list(grant([]).credential)).toEqual({ ok: true, resources: [] });
  });

  it("lists everything for registry-admin and nothing for a bad credential", () => {
    const { disclosure, grant, directory } = setup();
    const admin = grant([{ capability: "registry-admin", resource: { kind: "registry" } }]);
    const result = disclosure.list(admin.credential);
    assertDisclosureShape(result);
    expect(result.ok && result.resources.length).toBe(directory.size());
    expect(disclosure.list("bogus")).toEqual({ ok: false, reason: "unknown" });
  });

  it("does not let one lister see another's workspaces", () => {
    const { disclosure, grant, lister, WS2 } = setup();
    const a = grant([lister("workspace", [WS])]);
    const b = grant([lister("workspace", [WS2])]);
    expect(disclosure.list(a.credential)).toEqual({ ok: true, resources: [{ kind: "workspace", id: WS }] });
    expect(disclosure.list(b.credential)).toEqual({ ok: true, resources: [{ kind: "workspace", id: WS2 }] });
  });
});

describe("closed output shapes", () => {
  it("rejects unknown fields at any depth", () => {
    const { disclosure, grant, read, docsView } = setup();
    const { credential } = grant([read("view", [docsView])]);
    const ok = disclosure.status(credential, { kind: "view", id: docsView });
    expect(() => { assertDisclosureShape(ok); }).not.toThrow();
    expect(() => { assertDisclosureShape({ ...ok, root: PARENT_ROOT }); }).toThrow();
    expect(() => { assertDisclosureShape({ ok: true, status: { kind: "workspace", id: WS, root: PARENT_ROOT, rootDisclosure: "redacted" } }); }).toThrow();
    expect(() => { assertDisclosureShape({ ok: true, resources: [{ kind: "view", id: "x", workspaceId: WS }] }); }).toThrow();
    expect(() => { assertDisclosureShape({ ok: true, resources: [], total: 3 }); }).toThrow();
    expect(() => { assertDisclosureShape({ ok: false, reason: "not-granted", hint: "x" }); }).toThrow();
  });

  it("rejects object-valued identifiers in a status and in a list entry", () => {
    const objectId = { root: PARENT_ROOT };
    expect(() => { assertDisclosureShape({ ok: true, status: { kind: "history-binding", id: objectId } }); }).toThrow();
    expect(() => { assertDisclosureShape({ ok: true, status: { kind: "workspace", id: objectId, root: null, rootDisclosure: "redacted" } }); }).toThrow();
    expect(() => { assertDisclosureShape({ ok: true, resources: [{ kind: "workspace", id: objectId }] }); }).toThrow();
  });

  it("rejects a non-string workspaceId on a view status", () => {
    const { disclosure, grant, read, docsView } = setup();
    const { credential } = grant([read("view", [docsView])]);
    const ok = disclosure.status(credential, { kind: "view", id: docsView });
    if (!ok.ok) throw new Error("expected a granted status");
    const status = { ...ok.status, workspaceId: { root: PARENT_ROOT } };
    expect(() => { assertDisclosureShape({ ok: true, status }); }).toThrow();
  });

  it("rejects an unknown list kind", () => {
    expect(() => { assertDisclosureShape({ ok: true, resources: [{ kind: "root", id: "x" }] }); }).toThrow();
    expect(() => { assertDisclosureShape({ ok: true, resources: [{ kind: { a: 1 }, id: "x" }] }); }).toThrow();
  });
});

describe("concurrency and restart", () => {
  it("keeps concurrent callers isolated", async () => {
    const { disclosure, grant, read, lister, docsView, srcView, WS2 } = setup();
    const a = grant([read("view", [docsView]), lister("workspace", [WS])]);
    const b = grant([read("view", [srcView]), lister("workspace", [WS2])]);
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => Promise.resolve().then(() => {
        const who = i % 2 === 0 ? a : b;
        const own = i % 2 === 0 ? docsView : srcView;
        const ownWs = i % 2 === 0 ? WS : WS2;
        const other = i % 2 === 0 ? srcView : docsView;
        return {
          own: disclosure.status(who.credential, { kind: "view", id: own }),
          other: disclosure.status(who.credential, { kind: "view", id: other }),
          list: disclosure.list(who.credential),
          ownWs,
        };
      })),
    );
    for (const r of results) {
      expect(r.own.ok).toBe(true);
      expect(r.other).toEqual({ ok: false, reason: "not-granted" });
      expect(r.list).toEqual({ ok: true, resources: [{ kind: "workspace", id: r.ownWs }] });
    }
  });

  it("reproduces results from fresh instances with the same grants", () => {
    const first = setup();
    const second = setup();
    const run = (s: ReturnType<typeof setup>) => {
      const { credential } = s.grant([s.read("view", [s.docsView]), s.lister("workspace", [WS])]);
      const status = s.disclosure.status(credential, { kind: "view", id: s.docsView });
      if (!status.ok) throw new Error("expected status");
      const { grantId: _g, ...ctx } = (status.status as unknown as { visibilityContext: Record<string, unknown> }).visibilityContext;
      return { ctx, list: s.disclosure.list(credential) };
    };
    expect(run(second)).toEqual(run(first));
  });
});
