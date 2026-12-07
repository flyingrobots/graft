import { describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { OpenedResourceTable } from "../../../src/operations/opened-resource.js";
import { ReceiptIssuer } from "../../../src/daemon/receipt-envelope.js";
import {
  ReceiptLedger,
  OperationExplainer,
  assertExplanationShape,
  type StoredReceipt,
} from "../../../src/daemon/operation-explanation.js";

const WS = "ws_4ryqae2e6yt3ihteu43qq35fzu";
const DOCS = { root: "docs/", include: ["**/*"], exclude: [] };
const GRANT_ROOT = "/repo";

function setup(ledgerOptions: { ttlMs?: number; maxEntries?: number; store?: Map<string, StoredReceipt> } = {}) {
  let now = 1_000_000;
  let next = 0;
  const sessions = new SessionGrantRegistry({ nowMs: () => now });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const opened = new OpenedResourceTable({ next: (kind) => `${kind}_${String(++next)}` });
  const ledger = new ReceiptLedger({ nowMs: () => now, ...ledgerOptions });
  const issuer = new ReceiptIssuer({ sessions, views, opened, runtime: "daemon", ledger });
  const explainer = () => new OperationExplainer({ sessions, views, opened, ledger, nowMs: () => now });
  const viewId = views.define(WS, DOCS);
  const grant = (viewIds: string[] = [viewId]) => {
    const issued = sessions.issue({ roots: [GRANT_ROOT], ttlMs: 100_000 });
    capabilities.attach(issued.grantId, {
      capability: "workspace-read",
      resource: { kind: "view", ids: viewIds },
      actions: ["status"],
    });
    return issued;
  };
  return { sessions, capabilities, views, opened, ledger, issuer, explainer, viewId, grant, advance: (ms: number) => { now += ms; } };
}

function issueView(s: ReturnType<typeof setup>, credential: string) {
  const r = s.issuer.forView(credential, s.viewId, { operationId: "op_1", rule: "bounded-source-read" });
  if (!r.ok) throw new Error("issue failed");
  return r.receipt;
}

describe("explain-operation", () => {
  it("explains a receipt to its issuing grant and names what authorized it", () => {
    const s = setup();
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    const result = s.explainer().explain(g.credential, receipt.receiptId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const e = result.explanation;
    expect(e.receiptId).toBe(receipt.receiptId);
    expect(e.operationId).toBe("op_1");
    expect(e.authorizedBy).toEqual({ grantId: g.grantId, rule: "bounded-source-read", decision: "allowed" });
    expect(e.resourceScope).toEqual({ kind: "workspace-view", workspaceId: WS, workspaceViewId: s.viewId });
    expect(e.workspaceId).toBe(WS);
    expect(e.viewId).toBe(s.viewId);
    expect(e.retention.durability).toBe("session-only");
    assertExplanationShape(e);
  });

  it("carries no host path, view root or credential", () => {
    const s = setup();
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    const result = s.explainer().explain(g.credential, receipt.receiptId);
    const text = JSON.stringify(result);
    expect(text).not.toContain(GRANT_ROOT);
    expect(text).not.toContain("docs");
    expect(text).not.toContain(g.credential);
  });

  it("refuses another grant, an unknown ID and a lost record identically", () => {
    const s = setup();
    const g = s.grant();
    const other = s.grant();
    const receipt = issueView(s, g.credential);
    const foreign = s.explainer().explain(other.credential, receipt.receiptId);
    const unknown = s.explainer().explain(g.credential, "rct_unknownunknownunknownunknow");
    const restarted = new OperationExplainer({
      sessions: s.sessions, views: s.views, opened: s.opened, ledger: new ReceiptLedger({ nowMs: () => 0 }), nowMs: () => 0,
    }).explain(g.credential, receipt.receiptId);
    expect(foreign).toEqual({ ok: false, reason: "not-granted" });
    expect(unknown).toEqual(foreign);
    expect(restarted).toEqual(foreign);
  });

  it("refuses a malformed receipt ID without consulting the ledger", () => {
    const s = setup();
    const g = s.grant();
    for (const bad of [undefined, null, 5, {}, "", ["x"]]) {
      expect(s.explainer().explain(g.credential, bad as unknown as string)).toEqual({ ok: false, reason: "not-granted" });
    }
  });

  it("refuses a bad credential and a revoked or expired grant", () => {
    const s = setup();
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    expect(s.explainer().explain("nope", receipt.receiptId).ok).toBe(false);
    s.advance(200_000);
    const expired = s.explainer().explain(g.credential, receipt.receiptId);
    expect(expired).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses after the receipt TTL", () => {
    const s = setup({ ttlMs: 1000 });
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    expect(s.explainer().explain(g.credential, receipt.receiptId).ok).toBe(true);
    s.advance(1000);
    expect(s.explainer().explain(g.credential, receipt.receiptId)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("re-authorizes: a released object handle can no longer be explained", () => {
    const s = setup();
    const g = s.grant();
    const handle = s.opened.openObject(g.grantId, { readBytes: () => Promise.resolve(new Uint8Array()) });
    const r = s.issuer.forObject(g.credential, handle.objectId, { operationId: "op_o", rule: "r" });
    if (!r.ok) throw new Error("issue failed");
    const before = s.explainer().explain(g.credential, r.receipt.receiptId);
    expect(before.ok && before.explanation.workspaceId).toBe(null);
    expect(s.opened.release(g.grantId, handle.objectId)).toBe(true);
    expect(s.explainer().explain(g.credential, r.receipt.receiptId)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("re-authorizes: a released opened root can no longer be explained", () => {
    const s = setup();
    const g = s.grant();
    const root = s.opened.openRoot(g.grantId, { openBeneath: () => Promise.reject(new Error("unused")) });
    const r = s.issuer.forResolution(
      g.credential,
      { kind: "scoped-directory-workspace", rootId: root.rootId, reason: "no-repository-in-grant" },
      { operationId: "op_r", rule: "r" },
    );
    if (!r.ok) throw new Error("issue failed");
    const before = s.explainer().explain(g.credential, r.receipt.receiptId);
    expect(before.ok && before.explanation.resourceScope).toEqual({ kind: "opened-root", rootId: root.rootId });
    expect(s.opened.release(g.grantId, root.rootId)).toBe(true);
    expect(s.explainer().explain(g.credential, r.receipt.receiptId)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("re-authorizes: a released file object can no longer be explained through a resolution receipt", () => {
    const s = setup();
    const g = s.grant();
    const handle = s.opened.openObject(g.grantId, { readBytes: () => Promise.resolve(new Uint8Array()) });
    const r = s.issuer.forResolution(
      g.credential,
      { kind: "object-only-operation", receipt: { resourceScope: { kind: "file-object", objectId: handle.objectId } } } as never,
      { operationId: "op_f", rule: "r" },
    );
    if (!r.ok) throw new Error("issue failed");
    expect(s.explainer().explain(g.credential, r.receipt.receiptId).ok).toBe(true);
    s.opened.release(g.grantId, handle.objectId);
    expect(s.explainer().explain(g.credential, r.receipt.receiptId)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("fails closed on a malformed stored record instead of throwing", () => {
    const store = new Map<string, StoredReceipt>();
    const s = setup({ store });
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    const held = store.get(receipt.receiptId);
    if (held === undefined) throw new Error("not retained");
    for (const bad of [
      { ...held, scope: { kind: "bogus" } },
      { ...held, resolution: { kind: "bogus" } },
    ]) {
      store.set(receipt.receiptId, bad as unknown as StoredReceipt);
      expect(s.explainer().explain(g.credential, receipt.receiptId)).toEqual({ ok: false, reason: "not-granted" });
    }
  });

  it("re-authorizes: a view the grant no longer covers can no longer be explained", () => {
    const s = setup();
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    let covered = true;
    const views = new Proxy(s.views, {
      get(target, prop, receiver) {
        if (prop === "describe") {
          return (credential: string, viewId: string) =>
            covered ? target.describe(credential, viewId) : { ok: false, reason: "not-granted" };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const explainer = new OperationExplainer({ sessions: s.sessions, views, opened: s.opened, ledger: s.ledger });
    expect(explainer.explain(g.credential, receipt.receiptId).ok).toBe(true);
    covered = false;
    expect(explainer.explain(g.credential, receipt.receiptId)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("returns fresh results: mutating one never changes the next or the record", () => {
    const s = setup();
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    const first = s.explainer().explain(g.credential, receipt.receiptId);
    if (!first.ok) throw new Error("expected ok");
    (first.explanation.authorizedBy as { rule: string }).rule = "tampered";
    (first.explanation.resourceScope as { kind: string }).kind = "tampered";
    const second = s.explainer().explain(g.credential, receipt.receiptId);
    expect(second.ok && second.explanation.authorizedBy.rule).toBe("bounded-source-read");
    expect(second.ok && second.explanation.resourceScope.kind).toBe("workspace-view");
  });

  it("does not retain the caller's receipt object", () => {
    const s = setup();
    const g = s.grant();
    const receipt = issueView(s, g.credential) as { -readonly [K in keyof ReturnType<typeof issueView>]: unknown };
    receipt.operationId = "mutated";
    (receipt.policy as { rule: string }).rule = "mutated";
    const result = s.explainer().explain(g.credential, receipt.receiptId as string);
    expect(result.ok && result.explanation.operationId).toBe("op_1");
    expect(result.ok && result.explanation.authorizedBy.rule).toBe("bounded-source-read");
  });

  it("evicts the oldest record beyond capacity", () => {
    const s = setup({ maxEntries: 2 });
    const g = s.grant();
    const ids = [1, 2, 3].map((n) => {
      const r = s.issuer.forView(g.credential, s.viewId, { operationId: `op_${String(n)}`, rule: "r" });
      if (!r.ok) throw new Error("issue failed");
      return r.receipt.receiptId;
    });
    const [a, b, c] = ids as [string, string, string];
    expect(s.explainer().explain(g.credential, a).ok).toBe(false);
    expect(s.explainer().explain(g.credential, b).ok).toBe(true);
    expect(s.explainer().explain(g.credential, c).ok).toBe(true);
  });

  it("explaining never mutates the ledger", () => {
    const s = setup({ ttlMs: 1000 });
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    s.advance(5000);
    const before = s.ledger.size();
    s.explainer().explain(g.credential, receipt.receiptId);
    expect(s.ledger.size()).toBe(before);
  });

  it("rejects a record keyed under a different ID, failing closed", () => {
    const store = new Map<string, StoredReceipt>();
    const s = setup({ store });
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    const held = store.get(receipt.receiptId);
    if (held === undefined) throw new Error("not retained");
    store.set(receipt.receiptId, { ...held, receiptId: "rct_other" });
    expect(s.explainer().explain(g.credential, receipt.receiptId)).toEqual({ ok: false, reason: "not-granted" });
  });

  it("survives an own __proto__ receipt field by validating, not echoing", () => {
    const s = setup();
    const g = s.grant();
    const receipt = issueView(s, g.credential);
    const hostile = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(receipt)) hostile[key] = (receipt as unknown as Record<string, unknown>)[key];
    Object.defineProperty(hostile, "__proto__", { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
    expect(() => { s.ledger.record(hostile as never); }).toThrow(TypeError);
  });
});

describe("assertExplanationShape", () => {
  function valid() {
    const s = setup();
    const g = s.grant();
    const r = issueView(s, g.credential);
    const out = s.explainer().explain(g.credential, r.receiptId);
    if (!out.ok) throw new Error("expected ok");
    return out.explanation;
  }
  it("rejects unknown fields", () => {
    expect(() => { assertExplanationShape({ ...valid(), extra: 1 }); }).toThrow(TypeError);
  });
  it("rejects inherited fields", () => {
    const e = valid();
    const inherited = Object.create({ inheritedExtra: true }) as Record<string, unknown>;
    for (const [k, v] of Object.entries(e)) inherited[k] = v;
    expect(() => { assertExplanationShape(inherited); }).toThrow(TypeError);
    const nested = { ...e, authorizedBy: Object.assign(Object.create({ x: 1 }) as object, e.authorizedBy) };
    expect(() => { assertExplanationShape(nested); }).toThrow(TypeError);
  });
  it("rejects non-string IDs", () => {
    expect(() => { assertExplanationShape({ ...valid(), operationId: 5 }); }).toThrow(TypeError);
    expect(() => { assertExplanationShape({ ...valid(), receiptId: "" }); }).toThrow(TypeError);
  });
  it("rejects an unknown nested field", () => {
    const e = valid();
    expect(() => { assertExplanationShape({ ...e, authorizedBy: { ...e.authorizedBy, extra: 1 } }); }).toThrow(TypeError);
  });
});
