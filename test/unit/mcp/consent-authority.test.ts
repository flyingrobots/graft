import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createConsentAuthority, type AuditReceipt } from "../../../src/mcp/consent-authority.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

describe("consent authority records", () => {
  let root: string;
  let storeRoot: string;
  const NOW = new Date("2026-06-19T00:00:00.000Z");
  const ws = generateTypedId("workspace");
  const otherWs = generateTypedId("workspace");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-ca-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = () => {
    const store = createRecordStore({ root: storeRoot });
    const repos = createRecordRepositories(store);
    const consent = createConsentAuthority({ store, repos, now: () => NOW });
    const bindings = createHistoryBindingService(repos, () => NOW, consent.gate);
    return { store, repos, consent, bindings };
  };

  const scopes = new Map<string, { incarnationId: string; trackingScopeId: string }>();
  const grantInput = (over: Partial<{ consentAuthorityRecordId: string; workspaceId: string }> = {}) => {
    const g = {
      consentAuthorityRecordId: generateTypedId("consentAuthority"),
      workspaceId: ws,
      incarnationId: generateTypedId("incarnation"),
      trackingScopeId: generateTypedId("trackingScope"),
      ...over,
    };
    scopes.set(g.consentAuthorityRecordId, { incarnationId: g.incarnationId, trackingScopeId: g.trackingScopeId });
    return g;
  };

  const bindingInput = (consentAuthorityRecordId: string, workspaceId = ws): HistoryBindingInput => ({
    historyBindingId: generateTypedId("historyBinding"),
    historyStoreId: generateTypedId("historyStore"),
    workspaceId,
    incarnationId: scopes.get(consentAuthorityRecordId)?.incarnationId ?? generateTypedId("incarnation"),
    trackingScopeId: scopes.get(consentAuthorityRecordId)?.trackingScopeId ?? generateTypedId("trackingScope"),
    scope: { root: "docs/", include: ["**/*"], exclude: [] },
    storage: "graft-managed",
    provider: { kind: "echo-native", adapter: "echo" },
    watermark: { observedAt: NOW.toISOString(), commit: "abc123" },
    coverage: { basis: "git-history", continuity: "continuous" },
    trackingAuthorizationRef: "ta_456",
    consentAuthorityRecordId,
  });

  const receipt = (consentAuthorityRecordId: string, over: Record<string, unknown> = {}): AuditReceipt => ({
    receiptId: "cr_" + generateTypedId("view").slice(3, 20).replace(/[^a-z0-9]/g, "x"),
    workspaceId: ws,
    consentAuthorityRecordId,
    recordedAt: NOW.toISOString(),
    retentionDays: 90,
    containsAbsolutePaths: false,
    ...over,
  }) as AuditReceipt;

  it("grants an authority that reopens granted after a restart", async () => {
    const g = grantInput();
    await open().consent.grant(g);
    const again = await open().consent.get({ workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId });
    expect(again.status).toBe("ok");
    if (again.status !== "ok") return;
    expect(again.data.state).toBe("granted");
    expect(again.data.grantedAt).toBe(NOW.toISOString());
    expect(await open().consent.verify(ws, g.consentAuthorityRecordId)).toEqual({ valid: true });
  });

  it("treats an identical grant retry as a no-op and refuses a differing one", async () => {
    const { consent } = open();
    const g = grantInput();
    await consent.grant(g);
    await consent.grant(g);
    await expect(consent.grant({ ...g, trackingScopeId: generateTypedId("trackingScope") })).rejects.toThrow();
  });

  it("creates exactly one record when the same grant races", async () => {
    const g = grantInput();
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => open().consent.grant(g)));
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const names = await open().store.listNames(`workspaces/${ws}/consent-authority`);
    expect(names.filter((n) => n.endsWith(".json"))).toEqual([`${g.consentAuthorityRecordId}.json`]);
  });

  it("refuses malformed input before writing", async () => {
    const { consent, store } = open();
    await expect(consent.grant(grantInput({ consentAuthorityRecordId: "ca_nope" }))).rejects.toThrow();
    await expect(consent.grant(grantInput({ workspaceId: "ws_nope" }))).rejects.toThrow();
    expect(await store.listNames("workspaces")).toEqual([]);
  });

  it("reads a record with an unknown field as quarantined and invalid", async () => {
    const { consent, repos } = open();
    const g = grantInput();
    await consent.grant(g);
    const key = { workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId };
    const current = await repos.consentAuthorities.get(key);
    if (current.status !== "ok") throw new Error("setup");
    await repos.consentAuthorities.update(key, { ...current.data, extra: true }, current.generation);
    expect((await consent.get(key)).status).toBe("quarantined");
    expect(await consent.verify(ws, g.consentAuthorityRecordId)).toEqual({ valid: false, reason: "QUARANTINED" });
  });

  it("verifies absent and revoked authorities as invalid with a reason", async () => {
    const { consent } = open();
    expect(await consent.verify(ws, generateTypedId("consentAuthority"))).toEqual({ valid: false, reason: "ABSENT" });
    const g = grantInput();
    await consent.grant(g);
    await consent.revoke({ workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId });
    expect(await consent.verify(ws, g.consentAuthorityRecordId)).toEqual({ valid: false, reason: "REVOKED" });
  });

  it("refuses to activate a binding on an absent, revoked or foreign-workspace authority", async () => {
    const { consent, bindings } = open();
    await expect(bindings.activate(bindingInput(generateTypedId("consentAuthority")))).rejects.toThrow(/consent/i);
    const g = grantInput();
    await consent.grant(g);
    await expect(bindings.activate(bindingInput(g.consentAuthorityRecordId, otherWs))).rejects.toThrow(/consent/i);
    await consent.revoke({ workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId });
    await expect(bindings.activate(bindingInput(g.consentAuthorityRecordId))).rejects.toThrow(/consent/i);
  });

  it("revoking pauses only the bindings that cite the authority", async () => {
    const { consent, bindings } = open();
    const a = grantInput();
    const b = grantInput();
    await consent.grant(a);
    await consent.grant(b);
    const citing = bindingInput(a.consentAuthorityRecordId);
    const other = bindingInput(b.consentAuthorityRecordId);
    await bindings.activate(citing);
    await bindings.activate(other);
    await consent.revoke({ workspaceId: ws, consentAuthorityRecordId: a.consentAuthorityRecordId });
    const q1 = await bindings.query({ workspaceId: ws, historyBindingId: citing.historyBindingId });
    const q2 = await bindings.query({ workspaceId: ws, historyBindingId: other.historyBindingId });
    expect(q1.status === "readable" && q1.frozen && q1.binding.pauseReason).toBe("consent-revoked");
    expect(q2.status === "readable" && q2.frozen).toBe(false);
  });

  it("refuses to resume a binding while its authority is revoked", async () => {
    const { consent, bindings } = open();
    const g = grantInput();
    await consent.grant(g);
    const b = bindingInput(g.consentAuthorityRecordId);
    await bindings.activate(b);
    await consent.revoke({ workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId });
    await expect(bindings.resume({ workspaceId: ws, historyBindingId: b.historyBindingId })).rejects.toThrow(/consent/i);
    const q = await bindings.query({ workspaceId: ws, historyBindingId: b.historyBindingId });
    expect(q.status === "readable" && q.frozen).toBe(true);
  });

  it("is idempotent when revoke is retried and when two revokes race", async () => {
    const { consent } = open();
    const g = grantInput();
    await consent.grant(g);
    const key = { workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId };
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => open().consent.revoke(key)));
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    await consent.revoke(key);
    const rec = await consent.get(key);
    expect(rec.status === "ok" && rec.data.state).toBe("revoked");
    expect(rec.status === "ok" && rec.data.revokedAt).toBe(NOW.toISOString());
  });

  it("reconciles a crash between revoking the record and pausing the binding", async () => {
    const first = open();
    const g = grantInput();
    await first.consent.grant(g);
    const b = bindingInput(g.consentAuthorityRecordId);
    await first.bindings.activate(b);
    // Simulate the crash: the record flips to revoked but no pause happened.
    const key = { workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId };
    const current = await first.repos.consentAuthorities.get(key);
    if (current.status !== "ok") throw new Error("setup");
    await first.repos.consentAuthorities.update(
      key, { ...current.data, state: "revoked", revokedAt: NOW.toISOString() }, current.generation);

    const restarted = open();
    const before = await restarted.bindings.query({ workspaceId: ws, historyBindingId: b.historyBindingId });
    expect(before.status === "readable" && before.frozen).toBe(false);
    const report = await restarted.consent.reconcile(ws);
    expect(report.paused).toEqual([b.historyBindingId]);
    const after = await open().bindings.query({ workspaceId: ws, historyBindingId: b.historyBindingId });
    expect(after.status === "readable" && after.frozen).toBe(true);
    expect((await open().consent.reconcile(ws)).paused).toEqual([]);
  });

  it("refuses to prune the authority while a binding cites it", async () => {
    const { consent, bindings } = open();
    const g = grantInput();
    await consent.grant(g);
    const b = bindingInput(g.consentAuthorityRecordId);
    await bindings.activate(b);
    const key = { workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId };
    expect(await consent.checkPrunable(key)).toEqual({
      prunable: false, reason: "BINDING_EXISTS", historyBindingIds: [b.historyBindingId],
    });
    await consent.revoke(key);
    expect((await consent.checkPrunable(key)).prunable).toBe(false);
    const unused = grantInput();
    await consent.grant(unused);
    expect(await consent.checkPrunable({ workspaceId: ws, consentAuthorityRecordId: unused.consentAuthorityRecordId }))
      .toEqual({ prunable: true });
  });

  it("keeps audit receipts separate: optional, append-only and idempotent", async () => {
    const { consent, bindings } = open();
    const g = grantInput();
    await consent.grant(g);
    await bindings.activate(bindingInput(g.consentAuthorityRecordId)); // valid with no receipt
    const r = receipt(g.consentAuthorityRecordId);
    await consent.recordAudit(r);
    await consent.recordAudit(r);
    await expect(consent.recordAudit({ ...r, retentionDays: 30 })).rejects.toThrow();
    await expect(consent.recordAudit(receipt(g.consentAuthorityRecordId, { containsAbsolutePaths: true }))).rejects.toThrow();
    await expect(consent.recordAudit(receipt(g.consentAuthorityRecordId, { retentionDays: 0 }))).rejects.toThrow();
    await expect(consent.recordAudit(receipt(g.consentAuthorityRecordId, { extra: 1 }))).rejects.toThrow();
  });

  it("discloses residual audit receipts for one workspace only and reports retention expiry", async () => {
    const { consent } = open();
    const g = grantInput();
    const h = grantInput({ workspaceId: otherWs });
    await consent.grant(g);
    await consent.grant(h);
    const mine = receipt(g.consentAuthorityRecordId, { retentionDays: 90 });
    await consent.recordAudit(mine);
    await consent.recordAudit(receipt(h.consentAuthorityRecordId, { workspaceId: otherWs, retentionDays: 7 }));
    expect(await consent.residualRecords(ws)).toEqual([
      { kind: "consent-audit", retentionDays: 90, containsAbsolutePaths: false },
    ]);
    const day = 86_400_000;
    expect(consent.auditExpired(mine, new Date(NOW.getTime() + 89 * day))).toBe(false);
    expect(consent.auditExpired(mine, new Date(NOW.getTime() + 90 * day))).toBe(true);
  });
  it("fences activate: a revoke between the consent check and the binding write leaves no active binding", async () => {
    const { store, repos, consent } = open();
    const g = grantInput();
    await consent.grant(g);
    const key = { workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId };
    let checks = 0;
    const racing = async (w: string, id: string, sc: { incarnationId: string; trackingScopeId: string }): Promise<boolean> => {
      const ok = await consent.gate(w, id, sc);
      checks += 1;
      if (checks === 1) await consent.revoke(key); // lands after the check, before the write
      return ok;
    };
    const bindings = createHistoryBindingService(repos, () => NOW, racing);
    const b = bindingInput(g.consentAuthorityRecordId);
    await expect(bindings.activate(b)).rejects.toThrow(/consent/i);
    const q = await createHistoryBindingService(createRecordRepositories(store), () => NOW)
      .query({ workspaceId: ws, historyBindingId: b.historyBindingId });
    expect(q.status === "readable" && q.frozen).toBe(true);
    expect(q.status === "readable" && q.binding.pauseReason).toBe("consent-revoked");
  });

  it("fences resume: a revoke between the consent check and the write leaves the binding paused", async () => {
    const { repos, consent } = open();
    const g = grantInput();
    await consent.grant(g);
    const key = { workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId };
    const b = bindingInput(g.consentAuthorityRecordId);
    await createHistoryBindingService(repos, () => NOW, consent.gate).activate(b);
    const bk = { workspaceId: ws, historyBindingId: b.historyBindingId };
    await createHistoryBindingService(repos, () => NOW).pause(bk);
    let checks = 0;
    const racing = async (w: string, id: string, sc: { incarnationId: string; trackingScopeId: string }): Promise<boolean> => {
      const ok = await consent.gate(w, id, sc);
      checks += 1;
      if (checks === 1) await consent.revoke(key);
      return ok;
    };
    const bindings = createHistoryBindingService(repos, () => NOW, racing);
    await expect(bindings.resume(bk)).rejects.toThrow(/consent/i);
    const q = await bindings.query(bk);
    expect(q.status === "readable" && q.frozen).toBe(true);
    expect(q.status === "readable" && q.binding.pauseReason).toBe("consent-revoked");
  });

  it("reports unreadable audit receipts instead of dropping them from disclosure", async () => {
    const { store, consent } = open();
    const g = grantInput();
    await consent.grant(g);
    const r = receipt(g.consentAuthorityRecordId);
    await consent.recordAudit(r);
    const file = path.join(storeRoot, "consent", `${r.receiptId}.json`);
    expect(fs.existsSync(file)).toBe(true);
    fs.writeFileSync(file, "{ not json");
    expect(store).toBeDefined();
    const residual = await consent.residualRecords(ws);
    expect(residual).toHaveLength(1);
    expect(residual[0]?.kind).toBe("consent-audit-unreadable");
  });

  it("does not let consent for one incarnation and tracking scope authorize another", async () => {
    const { consent, bindings } = open();
    const g = grantInput();
    await consent.grant(g);
    const other = { ...bindingInput(g.consentAuthorityRecordId), trackingScopeId: generateTypedId("trackingScope") };
    await expect(bindings.activate(other)).rejects.toThrow(/consent/i);
    const otherInc = { ...bindingInput(g.consentAuthorityRecordId), incarnationId: generateTypedId("incarnation") };
    await expect(bindings.activate(otherInc)).rejects.toThrow(/consent/i);
    const own = bindingInput(g.consentAuthorityRecordId);
    await bindings.activate(own);
    const bk = { workspaceId: ws, historyBindingId: own.historyBindingId };
    await bindings.pause(bk);
    await bindings.resume(bk);
  });

  it("never prunes an authority while a quarantined binding might cite it, and reports it unreadable", async () => {
    const { consent, bindings } = open();
    const g = grantInput();
    await consent.grant(g);
    const b = bindingInput(g.consentAuthorityRecordId);
    await bindings.activate(b);
    fs.writeFileSync(path.join(storeRoot, "workspaces", ws, "history-bindings", `${b.historyBindingId}.json`), "{ not json");
    const fresh = open();
    await fresh.repos.historyBindings.get({ workspaceId: ws, historyBindingId: b.historyBindingId }); // quarantines it
    const key = { workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId };
    for (let i = 0; i < 2; i += 1) {
      expect(await fresh.consent.checkPrunable(key)).toEqual({
        prunable: false, reason: "BINDING_UNREADABLE", historyBindingIds: [b.historyBindingId],
      });
    }
    expect((await fresh.consent.reconcile(ws)).unreadable).toEqual([b.historyBindingId]);
  });

  it("refuses to recreate a quarantined authority as active", async () => {
    const { consent } = open();
    const g = grantInput();
    await consent.grant(g);
    const file = path.join(storeRoot, "workspaces", ws, "consent-authority", `${g.consentAuthorityRecordId}.json`);
    fs.writeFileSync(file, "{ not json");
    const fresh = open();
    expect((await fresh.consent.get({ workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId })).status)
      .toBe("quarantined");
    await expect(fresh.consent.grant(g)).rejects.toThrow();
    expect((await fresh.consent.verify(ws, g.consentAuthorityRecordId)).valid).toBe(false);
  });

  it("persists the consent-revoked reason on an operator-paused binding without resuming it", async () => {
    const { consent, bindings } = open();
    const g = grantInput();
    await consent.grant(g);
    const b = bindingInput(g.consentAuthorityRecordId);
    await bindings.activate(b);
    const bk = { workspaceId: ws, historyBindingId: b.historyBindingId };
    await bindings.pause(bk);
    await consent.revoke({ workspaceId: ws, consentAuthorityRecordId: g.consentAuthorityRecordId });
    const q = await bindings.query(bk);
    expect(q.status === "readable" && q.frozen).toBe(true);
    expect(q.status === "readable" && q.binding.lifecycle).toBe("paused");
    expect(q.status === "readable" && q.binding.pauseReason).toBe("consent-revoked");
  });

  it("keeps reporting a quarantined receipt on later calls", async () => {
    const { consent } = open();
    const g = grantInput();
    await consent.grant(g);
    const r = receipt(g.consentAuthorityRecordId);
    await consent.recordAudit(r);
    fs.writeFileSync(path.join(storeRoot, "consent", `${r.receiptId}.json`), "{ not json");
    const want = [{ kind: "consent-audit-unreadable", receiptId: r.receiptId }];
    expect(await consent.residualRecords(ws)).toEqual(want);
    expect(await consent.residualRecords(ws)).toEqual(want);
    expect(await open().consent.residualRecords(ws)).toEqual(want);
  });

  it("pauses a binding whose consent gate rejects after the write", async () => {
    const { repos, consent } = open();
    const g = grantInput();
    await consent.grant(g);
    const b = bindingInput(g.consentAuthorityRecordId);
    let checks = 0;
    const flaky = async (w: string, id: string, sc: { incarnationId: string; trackingScopeId: string }): Promise<boolean> => {
      checks += 1;
      if (checks === 2) throw new Error("gate unavailable");
      return consent.gate(w, id, sc);
    };
    const bindings = createHistoryBindingService(repos, () => NOW, flaky);
    await expect(bindings.activate(b)).rejects.toThrow(/gate unavailable/);
    const q = await createHistoryBindingService(repos, () => NOW)
      .query({ workspaceId: ws, historyBindingId: b.historyBindingId });
    expect(q.status === "readable" && q.frozen).toBe(true);
    expect(q.status === "readable" && q.binding.lifecycle).toBe("paused");
  });
});
