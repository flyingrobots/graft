import { describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";

function setup() {
  let now = 1_000_000;
  const sessions = new SessionGrantRegistry({ nowMs: () => now });
  const store = new ResourceCapabilityStore(sessions);
  const issued = sessions.issue({ roots: ["/work/docs"], ttlMs: 1000 });
  const attach = (capability: unknown) => store.attach(issued.grantId, capability);
  return { sessions, store, issued, attach, advance: (ms: number) => { now += ms; } };
}

const ref = (kind: string, id?: string) => (id === undefined ? { kind } : { kind, id });
const req = (capability: string, action: string, ...resources: unknown[]) => ({ capability, action, resources });

describe("resource-scoped capabilities", () => {
  it("authorizes an action on exactly the named resource", () => {
    const { store, issued, attach } = setup();
    expect(attach({ capability: "workspace-manage-history", resource: { kind: "history-binding", ids: ["hb_docs"] }, actions: ["pause", "resume"] })).toEqual({ ok: true });
    const allowed = store.authorize(issued.credential, req("workspace-manage-history", "pause", ref("history-binding", "hb_docs")));
    expect(allowed).toEqual({ ok: true, grantId: issued.grantId });
    for (const denied of [
      req("workspace-manage-history", "pause", ref("history-binding", "hb_full")),
      req("workspace-manage-history", "purge", ref("history-binding", "hb_docs")),
      req("workspace-manage-history", "pause", ref("history-binding", "hb_docs"), ref("history-binding", "hb_full")),
      req("workspace-manage-cache", "clear", ref("view", "hb_docs")),
      req("workspace-read", "status", ref("history-binding", "hb_docs")),
    ]) {
      expect(store.authorize(issued.credential, denied)).toEqual({ ok: false, reason: "not-granted" });
    }
  });

  it("treats selector IDs as exact strings, not patterns or prefixes", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-read", resource: { kind: "workspace", ids: ["ws_a*", "ws_b"] }, actions: ["status"] });
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("workspace", "ws_a*"))).ok).toBe(true);
    for (const id of ["ws_aa", "ws_a", "ws_b2", "ws_", "WS_B"]) {
      expect(store.authorize(issued.credential, req("workspace-read", "status", ref("workspace", id))).ok).toBe(false);
    }
  });

  it("never lets a binding or view grant disclose its parent workspace", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-read", resource: { kind: "history-binding", ids: ["hb_docs"] }, actions: ["status", "explain"] });
    attach({ capability: "workspace-read", resource: { kind: "view", ids: ["wv_docs"] }, actions: ["status"] });
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("history-binding", "hb_docs"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("view", "wv_docs"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("workspace", "ws_repo"))).ok).toBe(false);
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("registry"))).ok).toBe(false);
  });

  it("grants nothing to a caller who knows IDs but not the credential", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-read", resource: { kind: "workspace", ids: ["ws_a"] }, actions: ["status"] });
    const request = req("workspace-read", "status", ref("workspace", "ws_a"));
    expect(store.authorize(issued.grantId, request)).toEqual({ ok: false, reason: "unknown" });
    expect(store.authorize("not-a-credential", request)).toEqual({ ok: false, reason: "unknown" });
  });

  it("loses capabilities when the grant is revoked or expires", () => {
    const { store, sessions, issued, attach, advance } = setup();
    attach({ capability: "workspace-read", resource: { kind: "workspace", ids: ["ws_a"] }, actions: ["status"] });
    const request = req("workspace-read", "status", ref("workspace", "ws_a"));
    expect(store.authorize(issued.credential, request).ok).toBe(true);
    advance(1000);
    expect(store.authorize(issued.credential, request)).toEqual({ ok: false, reason: "expired" });
    const second = sessions.issue({ roots: ["/work/docs"], ttlMs: 1000 });
    store.attach(second.grantId, { capability: "workspace-read", resource: { kind: "workspace", ids: ["ws_a"] }, actions: ["status"] });
    sessions.revoke(second.grantId);
    expect(store.authorize(second.credential, request)).toEqual({ ok: false, reason: "revoked" });
  });

  it("keeps capabilities separate between grants", () => {
    const { sessions, store, issued, attach } = setup();
    const other = sessions.issue({ roots: ["/work/other"], ttlMs: 1000 });
    attach({ capability: "workspace-read", resource: { kind: "workspace", ids: ["ws_a"] }, actions: ["status"] });
    expect(store.authorize(other.credential, req("workspace-read", "status", ref("workspace", "ws_a")))).toEqual({ ok: false, reason: "not-granted" });
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("workspace", "ws_a"))).ok).toBe(true);
  });

  it("requires both old and new bindings for relink", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-manage-history", resource: { kind: "history-binding", ids: ["hb_old"] }, actions: ["relink"] });
    const both = req("workspace-manage-history", "relink", ref("history-binding", "hb_old"), ref("history-binding", "hb_new"));
    expect(store.authorize(issued.credential, both).ok).toBe(false);
    attach({ capability: "workspace-manage-history", resource: { kind: "history-binding", ids: ["hb_new"] }, actions: ["relink"] });
    expect(store.authorize(issued.credential, both).ok).toBe(true);
  });

  it("clears cache only for authorized views", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-manage-cache", resource: { kind: "view", ids: ["wv_docs"] }, actions: ["clear"] });
    expect(store.authorize(issued.credential, req("workspace-manage-cache", "clear", ref("view", "wv_docs"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("workspace-manage-cache", "clear", ref("view", "wv_docs"), ref("view", "wv_full"))).ok).toBe(false);
    expect(store.authorize(issued.credential, req("workspace-manage-cache", "prune", ref("view", "wv_docs"))).ok).toBe(false);
  });

  it("reserves whole-workspace forget and registry-wide prune", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-manage-history", resource: { kind: "history-binding", ids: ["hb_docs"] }, actions: ["purge", "pause"] });
    attach({ capability: "workspace-manage-cache", resource: { kind: "view", ids: ["wv_docs"] }, actions: ["prune"] });
    expect(store.authorize(issued.credential, req("workspace-manage-history", "forget", ref("workspace", "ws_repo"))).ok).toBe(false);
    expect(store.authorize(issued.credential, req("workspace-manage-cache", "prune", ref("registry"))).ok).toBe(false);
    attach({ capability: "workspace-manage-history", resource: { kind: "workspace", ids: ["ws_repo"] }, actions: ["forget"] });
    expect(store.authorize(issued.credential, req("workspace-manage-history", "forget", ref("workspace", "ws_repo"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("workspace-manage-cache", "prune", ref("registry"))).ok).toBe(false);
  });

  it("lets registry-admin authorize any valid request, including registry-wide ones", () => {
    const { store, issued, attach } = setup();
    expect(attach({ capability: "registry-admin", resource: { kind: "registry" } })).toEqual({ ok: true });
    expect(store.authorize(issued.credential, req("workspace-manage-cache", "prune", ref("registry"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("workspace-manage-history", "forget", ref("workspace", "ws_any"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("registry-admin", "list", ref("registry"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("workspace-read", "bogus-action", ref("workspace", "ws_any")))).toEqual({ ok: false, reason: "invalid-request" });
  });

  it("requires every request in authorizeAll, so target mutation is additive", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-manage-history", resource: { kind: "history-binding", ids: ["hb_repo_local"] }, actions: ["purge"] });
    const purge = req("workspace-manage-history", "purge", ref("history-binding", "hb_repo_local"));
    const mutate = req("workspace-mutate-target", "mutate", ref("workspace", "ws_repo"));
    expect(store.authorizeAll(issued.credential, [purge, mutate]).ok).toBe(false);
    attach({ capability: "workspace-mutate-target", resource: { kind: "workspace", ids: ["ws_repo"] }, actions: ["mutate"] });
    expect(store.authorizeAll(issued.credential, [purge, mutate]).ok).toBe(true);
    expect(store.authorizeAll(issued.credential, []).ok).toBe(false);
  });

  it("filters listings to resources a registry-list selector names", () => {
    const { store, issued, attach } = setup();
    const all = [ref("workspace", "ws_a"), ref("workspace", "ws_b"), ref("workspace", "ws_c")];
    expect(store.visibleResources(issued.credential, all)).toEqual([]);
    attach({ capability: "registry-list", resource: { kind: "workspace", ids: ["ws_a", "ws_c"] }, actions: ["list"] });
    expect(store.visibleResources(issued.credential, all)).toEqual([ref("workspace", "ws_a"), ref("workspace", "ws_c")]);
    expect(store.visibleResources("bad-credential", all)).toEqual([]);
  });

  it("shows the whole registry to registry-admin", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "registry-admin", resource: { kind: "registry" } });
    const all = [ref("workspace", "ws_a"), ref("workspace", "ws_b")];
    expect(store.visibleResources(issued.credential, all)).toEqual(all);
  });

  it("rejects malformed capability definitions and attaches nothing", () => {
    const { store, issued, attach } = setup();
    const bad: unknown[] = [
      null, "workspace-read", [],
      { capability: "workspace-everything", resource: { kind: "workspace", ids: ["a"] }, actions: ["status"] },
      { capability: "workspace-read", resource: { kind: "workspace", ids: ["a"] }, actions: ["purge"] },
      { capability: "workspace-read", resource: { kind: "registry", ids: ["a"] }, actions: ["status"] },
      { capability: "workspace-read", resource: { kind: "workspace", ids: [] }, actions: ["status"] },
      { capability: "workspace-read", resource: { kind: "workspace", ids: [""] }, actions: ["status"] },
      { capability: "workspace-read", resource: { kind: "workspace", ids: [1] }, actions: ["status"] },
      { capability: "workspace-read", resource: { kind: "workspace", ids: ["a"] }, actions: [] },
      { capability: "workspace-read", resource: { kind: "workspace", ids: ["a"] } },
      { capability: "workspace-read", resource: { kind: "workspace", ids: ["a"] }, actions: ["status"], extra: true },
      { capability: "registry-admin", resource: { kind: "workspace", ids: ["a"] } },
      { capability: "registry-admin", resource: { kind: "registry" }, actions: ["list"] },
    ];
    for (const definition of bad) {
      const result = attach(definition);
      expect(result.ok).toBe(false);
    }
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("workspace", "a"))).ok).toBe(false);
    expect(store.attach("grant_unknown", { capability: "registry-admin", resource: { kind: "registry" } })).toEqual({ ok: false, reason: "unknown-grant" });
  });

  it("refuses malformed requests", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "registry-admin", resource: { kind: "registry" } });
    for (const request of [
      null, {}, req("workspace-read", "status"),
      req("nope", "status", ref("workspace", "a")),
      req("workspace-read", "status", ref("nonsense", "a")),
      req("workspace-read", "status", { kind: "workspace" }),
      req("workspace-read", "status", { kind: "workspace", id: "" }),
      { ...req("workspace-read", "status", ref("workspace", "a")), extra: 1 },
    ]) {
      expect(store.authorize(issued.credential, request)).toEqual({ ok: false, reason: "invalid-request" });
    }
  });

  it("does not let an ID granted for one resource kind authorize another kind", () => {
    const { store, issued, attach } = setup();
    attach({ capability: "workspace-read", resource: { kind: "view", ids: ["same_id"] }, actions: ["status"] });
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("view", "same_id"))).ok).toBe(true);
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("workspace", "same_id"))).ok).toBe(false);
    expect(store.authorize(issued.credential, req("workspace-read", "status", ref("history-binding", "same_id"))).ok).toBe(false);
  });

  it("refuses authorizeAll without a live credential", () => {
    const { store, sessions, issued, attach } = setup();
    attach({ capability: "workspace-read", resource: { kind: "workspace", ids: ["ws_a"] }, actions: ["status"] });
    const request = req("workspace-read", "status", ref("workspace", "ws_a"));
    expect(store.authorizeAll(issued.grantId, [request])).toEqual({ ok: false, reason: "unknown" });
    sessions.revoke(issued.grantId);
    expect(store.authorizeAll(issued.credential, [request])).toEqual({ ok: false, reason: "revoked" });
  });
});
