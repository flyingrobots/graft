import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOperationPlan } from "../../../src/contracts/operation-plan.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createActivationService, type MaintenanceMode } from "../../../src/mcp/activation.js";
import { createConsentAuthority } from "../../../src/mcp/consent-authority.js";
import {
  DurableGrantError,
  createDurableGrantMaintenance,
  type DurableGrantHooks,
} from "../../../src/mcp/durable-grant-maintenance.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { operationIdFor } from "../../../src/mcp/mutation-journal.js";
import { createPauseResumeService, type PauseResumeSeams } from "../../../src/mcp/pause-resume.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";
import { createWorkspaceForgetter, type ForgetHooks } from "../../../src/mcp/workspace-forget.js";

describe("durable-grant maintenance", () => {
  let tmp: string;
  let home: string;
  let clock: Date;
  const ws = generateTypedId("workspace");
  const gid = "grant_one";

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-dg-")));
    home = path.join(tmp, "home");
    clock = new Date("2026-06-19T00:30:00.000Z");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const iso = (minutes: number): string => new Date(clock.getTime() + minutes * 60_000).toISOString();

  const open = (hooks?: DurableGrantHooks) => {
    const store = createRecordStore({ root: home });
    const repos = createRecordRepositories(store);
    const consent = createConsentAuthority({ store, repos, now: () => clock });
    return {
      consent,
      bindings: createHistoryBindingService(repos, () => clock, consent.gate),
      activation: createActivationService({ root: home, now: () => clock }),
      grants: createDurableGrantMaintenance({ root: home, now: () => clock, ...(hooks === undefined ? {} : { hooks }) }),
      pr: createPauseResumeService({ root: home, now: () => clock }),
    };
  };

  async function activate(mode: MaintenanceMode = "durable-grant", over: Partial<HistoryBindingInput> = {}) {
    const binding: HistoryBindingInput = {
      historyBindingId: generateTypedId("historyBinding"),
      historyStoreId: generateTypedId("historyStore"),
      workspaceId: ws,
      incarnationId: generateTypedId("incarnation"),
      trackingScopeId: generateTypedId("trackingScope"),
      scope: { root: "docs/", include: ["**/*.md"], exclude: [] },
      storage: "graft-managed",
      provider: { kind: "echo-native", adapter: "echo" },
      watermark: { observedAt: clock.toISOString(), commit: "abc123" },
      coverage: { basis: "git-history", continuity: "continuous" },
      trackingAuthorizationRef: "ta_456",
      consentAuthorityRecordId: generateTypedId("consentAuthority"),
      ...over,
    };
    const planned = buildOperationPlan({
      operation: "track", workspaceId: ws, incarnationId: binding.incarnationId,
      createdAt: "2026-06-19T00:00:00.000Z", expiresAt: "2026-06-19T01:00:00.000Z",
      preconditions: { grantEpoch: 1 },
      effects: { targets: ["docs/"], writeTargets: ["docs/"], targetRepoMutation: false, retainedArtifacts: [] },
      residualRecords: [], approval: {},
    });
    if (!planned.ok) throw new Error(planned.reason);
    await open().activation.activate({ idempotencyKey: `act-${binding.historyBindingId}-${binding.consentAuthorityRecordId}`, plan: planned.plan, binding, maintenanceMode: mode });
    return { binding, key: { workspaceId: ws, historyBindingId: binding.historyBindingId } };
  }

  const later = (minutes: number) => ({
    watermark: { observedAt: iso(minutes), commit: `c${String(minutes)}` },
    coverage: { basis: "git-history", continuity: "continuous" } as const,
  });
  const queryOf = async (key: { workspaceId: string; historyBindingId: string }) => {
    const q = await open().bindings.query(key);
    if (q.status !== "readable") throw new Error(`unexpected ${q.status}`);
    return q;
  };
  const watermarkOf = async (key: { workspaceId: string; historyBindingId: string }) => (await queryOf(key)).binding.watermark.observedAt;
  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try { await p; } catch (e: unknown) { return e instanceof DurableGrantError ? e.code : `other:${String(e)}`; }
    return "none";
  };
  const grantFile = (hb: string) => path.join(home, "workspaces", ws, "maintenance-grants", `${hb}.json`);
  const plant = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
  };
  const install = (key: { workspaceId: string; historyBindingId: string }, over: { grantId?: string; expiresAt?: string; revocationEpoch?: number } = {}) =>
    open().grants.installGrant({ ...key, grantId: gid, expiresAt: iso(60), revocationEpoch: 1, ...over });

  it("updates history between sessions while the grant is live, across restarts", async () => {
    const { key } = await activate();
    await install(key);
    await open().grants.update({ ...key, update: later(5) });
    expect(await watermarkOf(key)).toBe(iso(5));
    await open().grants.update({ ...key, update: later(6) });
    expect(await watermarkOf(key)).toBe(iso(6));
    expect(await open().grants.grant(key)).toEqual({ state: "active", grantId: gid, expiresAt: iso(60), revocationEpoch: 1 });
  });

  it("refuses updates with no grant, a session-bound registration, or an unregistered binding", async () => {
    const { key } = await activate();
    const before = await watermarkOf(key);
    expect(await codeOf(open().grants.update({ ...key, update: later(5) }))).toBe("NO_GRANT");
    expect(await watermarkOf(key)).toBe(before);
    const sb = await activate("session-bound");
    expect(await codeOf(open().grants.installGrant({ ...sb.key, grantId: gid, expiresAt: iso(60), revocationEpoch: 1 }))).toBe("WRONG_MODE");
    expect(await codeOf(open().grants.update({ ...sb.key, update: later(5) }))).toBe("WRONG_MODE");
    const none = { workspaceId: ws, historyBindingId: generateTypedId("historyBinding") };
    expect(await codeOf(open().grants.installGrant({ ...none, grantId: gid, expiresAt: iso(60), revocationEpoch: 1 }))).toBe("NOT_REGISTERED");
  });

  it("pauses automatically at expiry, refuses the update, and keeps frozen history readable", async () => {
    const { key } = await activate();
    await install(key, { expiresAt: iso(10) });
    await open().grants.update({ ...key, update: later(5) });
    clock = new Date(iso(10));
    expect(await codeOf(open().grants.update({ ...key, update: later(11) }))).toBe("GRANT_EXPIRED");
    const q = await queryOf(key);
    expect(q).toMatchObject({ frozen: true, binding: { lifecycle: "paused", pauseReason: "authority-expired" } });
    expect(q.binding.watermark.observedAt).toBe(iso(-5));
    expect(await open().grants.grant(key)).toMatchObject({ state: "expired" });
  });

  it("refuses an expired grant as expired even when consent is also revoked, before any authorizing write", async () => {
    const { key, binding } = await activate();
    await install(key, { expiresAt: iso(10) });
    const o = open();
    await o.consent.revoke({ workspaceId: ws, consentAuthorityRecordId: binding.consentAuthorityRecordId });
    clock = new Date(iso(10));
    expect(await codeOf(o.grants.update({ ...key, update: later(11) }))).toBe("GRANT_EXPIRED");
  });

  it("pauses automatically on revocation, with no update landing", async () => {
    const { key } = await activate();
    await install(key);
    await open().grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 2 });
    expect(await queryOf(key)).toMatchObject({ frozen: true, binding: { pauseReason: "authority-expired" } });
    expect(await codeOf(open().grants.update({ ...key, update: later(5) }))).toBe("GRANT_REVOKED");
    expect(await open().grants.grant(key)).toEqual({ state: "revoked", grantId: gid, expiresAt: iso(60), revocationEpoch: 2 });
  });

  it("honors an interrupted revocation: revoked on record, binding not yet paused", async () => {
    const { key } = await activate();
    await install(key);
    const crashing = open({ afterRevokeRecorded: () => Promise.reject(new Error("crash")) });
    await expect(crashing.grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 2 })).rejects.toThrow("crash");
    expect((await queryOf(key)).binding.lifecycle).toBe("active");
    expect(await codeOf(open().grants.update({ ...key, update: later(5) }))).toBe("GRANT_REVOKED");
    expect((await queryOf(key)).binding.lifecycle).toBe("paused");
  });

  it("enforce pauses a lapsed grant without an update and reports a fresh projection", async () => {
    const { key } = await activate();
    expect(await open().grants.enforce(key)).toEqual({ outcome: "no-grant" });
    await install(key, { expiresAt: iso(10) });
    expect(await open().grants.enforce(key)).toEqual({ outcome: "live" });
    clock = new Date(iso(10));
    const out = await open().grants.enforce(key);
    expect(out).toEqual({ outcome: "paused" });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((await queryOf(key)).binding.lifecycle).toBe("paused");
    expect(await open().grants.enforce(key)).toEqual({ outcome: "paused" });
  });

  it("does not pause a binding for a renewal that landed after the lapse was observed", async () => {
    const { key } = await activate();
    await install(key, { expiresAt: iso(10) });
    clock = new Date(iso(11));
    let fired = 0;
    const racing = open({
      afterGrantRead: async () => {
        fired += 1;
        if (fired === 1) await open().grants.installGrant({ ...key, grantId: gid, expiresAt: iso(120), revocationEpoch: 1 });
      },
    });
    await racing.grants.update({ ...key, update: later(12) });
    expect(fired).toBe(2);
    expect(await watermarkOf(key)).toBe(iso(12));
    expect((await queryOf(key)).binding.lifecycle).toBe("active");
  });

  it("refuses an update whose grant is revoked between the read and the authorization", async () => {
    const { key } = await activate();
    await install(key);
    const before = await watermarkOf(key);
    let fired = 0;
    const racing = open({
      afterGrantRead: async () => {
        fired += 1;
        if (fired === 1) await open().grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 2 });
      },
    });
    expect(await codeOf(racing.grants.update({ ...key, update: later(5) }))).toBe("GRANT_REVOKED");
    expect(await watermarkOf(key)).toBe(before);
  });

  /** Tries to replace the grant while another operation is between its grant write and its pause. */
  const renewDuring = async (key: { workspaceId: string; historyBindingId: string }, revocationEpoch: number): Promise<string> => {
    const renewer = createDurableGrantMaintenance({ root: home, now: () => clock, lockWaitMs: 20 });
    try {
      await renewer.installGrant({ ...key, grantId: "grant_renewed", expiresAt: iso(120), revocationEpoch });
      return "installed";
    } catch (error: unknown) {
      return error instanceof Error && error.message.startsWith("Timed out waiting for record lock") ? "waiting" : String(error);
    }
  };

  it("keeps a renewal out between recording a lapse and pausing the binding", async () => {
    const { key } = await activate();
    await install(key, { expiresAt: iso(10) });
    clock = new Date(iso(10));
    const seen: string[] = [];
    const o = open({ afterLapseRecorded: async () => { seen.push(await renewDuring(key, 1)); } });
    expect(await o.grants.enforce(key)).toEqual({ outcome: "paused" });
    expect(seen).toEqual(["waiting"]);
    // The pause belongs to the lapsed grant: no live grant exists beside the paused binding.
    expect(await open().grants.grant(key)).toMatchObject({ state: "expired", grantId: gid });
    expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
    expect(await renewDuring(key, 1)).toBe("installed");
  });

  it("keeps a renewal out between recording a revocation and pausing the binding", async () => {
    const { key } = await activate();
    await install(key);
    const seen: string[] = [];
    const o = open({ afterRevokeRecorded: async () => { seen.push(await renewDuring(key, 3)); } });
    await o.grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 2 });
    expect(seen).toEqual(["waiting"]);
    expect(await open().grants.grant(key)).toMatchObject({ state: "revoked", grantId: gid });
    expect((await queryOf(key)).binding.lifecycle).toBe("paused");
    expect(await renewDuring(key, 3)).toBe("installed");
  });

  it("accepts optional history fields that are explicitly undefined, as if they were omitted", async () => {
    const { key } = await activate();
    await install(key);
    await open().grants.update({
      ...key,
      update: {
        watermark: { observedAt: iso(5), commit: undefined, sequence: undefined },
        coverage: { basis: "observed-events", continuity: "gapped", from: undefined, through: { commit: undefined, observedAt: iso(5) } },
      },
    });
    const { watermark, coverage } = (await queryOf(key)).binding;
    expect(watermark).toEqual({ observedAt: iso(5) });
    expect(coverage).toEqual({ basis: "observed-events", continuity: "gapped", through: { observedAt: iso(5) } });
    const refused: unknown[] = [
      { ...later(6), extra: undefined },
      { ...later(6), watermark: { observedAt: iso(6), extra: undefined } },
      { ...later(6), watermark: { observedAt: undefined } },
      undefined,
    ];
    for (const update of refused) {
      await expect(open().grants.update({ ...key, update: update as never })).rejects.toThrow(/Invalid history update/);
    }
    expect(await watermarkOf(key)).toBe(iso(5));
  });

  it("refuses when the grant expires before the authorizing write lands, writes no history and pauses", async () => {
    const { key } = await activate();
    await install(key, { expiresAt: iso(10) });
    const before = await watermarkOf(key);
    const racing = open({ afterAuthorizingWrite: () => { clock = new Date(iso(10)); return Promise.resolve(); } });
    expect(await codeOf(racing.grants.update({ ...key, update: later(5) }))).toBe("GRANT_EXPIRED");
    expect(await watermarkOf(key)).toBe(before);
    expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
  });

  it("writes no history when a revocation completes after the authorizing write", async () => {
    const { key } = await activate();
    await install(key);
    const before = await watermarkOf(key);
    const racing = open({ afterAuthorizingWrite: () => open().grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 2 }) });
    await expect(racing.grants.update({ ...key, update: later(5) })).rejects.toThrow(/paused \(its authority expired\)/);
    expect(await watermarkOf(key)).toBe(before);
    expect(await open().grants.grant(key)).toMatchObject({ state: "revoked", revocationEpoch: 2 });
    expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
  });

  it("never lets a lower or revoked epoch replace a grant", async () => {
    const { key } = await activate();
    await install(key, { revocationEpoch: 5 });
    expect(await codeOf(install(key, { revocationEpoch: 4 }))).toBe("STALE_EPOCH");
    await install(key, { revocationEpoch: 5, expiresAt: iso(90) });
    await open().grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 6 });
    expect(await codeOf(install(key, { revocationEpoch: 6 }))).toBe("STALE_EPOCH");
    expect(await codeOf(install(key, { revocationEpoch: 5 }))).toBe("STALE_EPOCH");
    expect(await codeOf(open().grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 3 }))).toBe("STALE_EPOCH");
    expect(await codeOf(open().grants.revokeGrant({ ...key, grantId: "grant_other", revocationEpoch: 9 }))).toBe("GRANT_MISMATCH");
    expect(await open().grants.grant(key)).toMatchObject({ state: "revoked", revocationEpoch: 6 });
    await install(key, { revocationEpoch: 7 });
    expect(await open().grants.grant(key)).toMatchObject({ state: "active", revocationEpoch: 7 });
  });

  it("refuses an update naming a different grant", async () => {
    const { key } = await activate();
    await install(key);
    expect(await codeOf(open().grants.update({ ...key, grantId: "grant_other", update: later(5) }))).toBe("GRANT_MISMATCH");
    await open().grants.update({ ...key, grantId: gid, update: later(5) });
  });

  it("keeps one consistent record when installs of the same epoch race", async () => {
    const { key } = await activate();
    const ids = ["grant_aaa", "grant_bbb", "grant_ccc"];
    const results = await Promise.all(ids.map((id) => codeOf(install(key, { grantId: id }))));
    expect(results.filter((r) => r === "none").length).toBeGreaterThanOrEqual(1);
    const g = await open().grants.grant(key);
    expect(g).toMatchObject({ state: "active" });
    expect(ids).toContain((g as { grantId: string }).grantId);
  });

  it("fails closed on a damaged, foreign-keyed or malformed grant record, and grant() never writes", async () => {
    const { key, binding } = await activate();
    const good = {
      schemaVersion: 1, workspaceId: ws, historyBindingId: binding.historyBindingId, grantId: gid,
      state: "active", expiresAt: iso(60), revocationEpoch: 1, sequence: 0,
    };
    const envelope = (data: unknown): string => JSON.stringify({ schemaVersion: 1, generation: 1, data });
    const variants: Record<string, string> = {
      garbage: "{not json",
      unknownField: envelope({ ...good, extra: 1 }),
      numericGrantId: envelope({ ...good, grantId: 7 }),
      foreignBinding: envelope({ ...good, historyBindingId: generateTypedId("historyBinding") }),
      foreignWorkspace: envelope({ ...good, workspaceId: generateTypedId("workspace") }),
      negativeEpoch: envelope({ ...good, revocationEpoch: -1 }),
      badState: envelope({ ...good, state: "maybe" }),
      protoField: envelope(JSON.parse(`{"__proto__":{"x":1},"schemaVersion":1}`)),
    };
    plant(grantFile(binding.historyBindingId), envelope(good));
    await open().grants.update({ ...key, update: later(5) });
    const dir = path.dirname(grantFile(binding.historyBindingId));
    for (const [name, content] of Object.entries(variants)) {
      for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
      plant(grantFile(binding.historyBindingId), content);
      // Read-only inspection reports quarantine without moving the record.
      expect(await open().grants.grant(key), name).toEqual({ state: "quarantined" });
      expect(fs.readdirSync(dir), name).toEqual([path.basename(grantFile(binding.historyBindingId))]);
      expect(await codeOf(open().grants.update({ ...key, update: later(6) })), name).toBe("QUARANTINED");
      expect(await codeOf(install(key, { revocationEpoch: 9 })), name).toBe("QUARANTINED");
      expect((await queryOf(key)).binding.lifecycle, name).toBe("active");
    }
  });

  it("fails closed on a quarantined registration", async () => {
    const { key, binding } = await activate();
    await install(key);
    const reg = path.join(home, "workspaces", ws, "maintenance", `${binding.historyBindingId}.json`);
    fs.writeFileSync(reg, "{not json", { mode: 0o600 });
    expect(await codeOf(open().grants.update({ ...key, update: later(5) }))).toBe("QUARANTINED");
    expect(await codeOf(open().grants.enforce(key))).toBe("QUARANTINED");
  });

  it("rejects malformed, inherited and non-string input, preserving an own __proto__ key for validation", async () => {
    const { key } = await activate();
    const o = open();
    for (const bad of [7, "", "Bad Id", "x", undefined, null]) {
      await expect(o.grants.installGrant({ ...key, grantId: bad as never, expiresAt: iso(30), revocationEpoch: 1 })).rejects.toThrow(/grant/i);
    }
    for (const bad of [-1, 1.5, "1", Number.NaN, 2 ** 60, undefined]) {
      await expect(o.grants.installGrant({ ...key, grantId: gid, expiresAt: iso(30), revocationEpoch: bad as never })).rejects.toThrow(/epoch/i);
    }
    await expect(o.grants.installGrant({ ...key, grantId: gid, expiresAt: "tomorrow", revocationEpoch: 1 })).rejects.toThrow(/expiresAt/);
    await expect(o.grants.installGrant({ ...key, grantId: gid, expiresAt: iso(-1), revocationEpoch: 1 })).rejects.toThrow(/expiresAt/);
    const inherited = Object.create({ grantId: gid }) as Record<string, unknown>;
    Object.assign(inherited, key, { expiresAt: iso(30), revocationEpoch: 1 });
    await expect(o.grants.installGrant(inherited as never)).rejects.toThrow(/grant/i);
    const withProto = JSON.parse(`{"__proto__":{"polluted":true}}`) as Record<string, unknown>;
    Object.assign(withProto, {});
    await install(key);
    await expect(o.grants.update({ ...key, update: { ...later(5), ...withProto } as never })).rejects.toThrow(/Invalid history update/);
    const protoUpdate = Object.defineProperty({ ...later(5) }, "__proto__", { value: { x: 1 }, enumerable: true });
    await expect(o.grants.update({ ...key, update: protoUpdate as never })).rejects.toThrow(/Invalid history update/);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("applies the payload that was validated even if the caller mutates it during an await", async () => {
    const { key } = await activate();
    await install(key);
    const payload = later(5);
    const racing = open({ afterGrantRead: () => { (payload.watermark as { observedAt: string }).observedAt = "tampered"; return Promise.resolve(); } });
    await racing.grants.update({ ...key, update: payload });
    expect(await watermarkOf(key)).toBe(iso(5));
  });

  it("stops updates when the binding's own authority expires, even with a live grant", async () => {
    const { key } = await activate("durable-grant", { authorityExpiresAt: iso(10) });
    await install(key);
    const before = await watermarkOf(key);
    clock = new Date(iso(10));
    expect(await open().grants.grant(key)).toMatchObject({ state: "active" });
    await expect(open().grants.update({ ...key, update: later(11) })).rejects.toThrow(/its authority expired/);
    expect(await watermarkOf(key)).toBe(before);
    expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
  });

  it("stops updates when consent is revoked, even with a live grant", async () => {
    const { key, binding } = await activate();
    await install(key);
    const o = open();
    await o.consent.revoke({ workspaceId: ws, consentAuthorityRecordId: binding.consentAuthorityRecordId });
    expect(await codeOf(o.grants.update({ ...key, update: later(5) }))).toBe("CONSENT_REVOKED");
  });

  it("returns fresh named-field projections that never echo stored records", async () => {
    const { key } = await activate();
    await install(key);
    const g = await open().grants.grant(key);
    expect(Object.keys(g).sort()).toEqual(["expiresAt", "grantId", "revocationEpoch", "state"]);
    expect(Object.getPrototypeOf(g)).toBe(Object.prototype);
    const again = await open().grants.grant(key);
    expect(again).not.toBe(g);
  });

  describe("forgetting history that a grant maintains", () => {
    const historyOnly = { registry: false, cache: false, history: true };
    const forgetter = (hooks?: ForgetHooks, journalStore?: RecordStore) => createWorkspaceForgetter({
      root: home, now: () => clock, authorize: () => true,
      ...(hooks === undefined ? {} : { hooks }), ...(journalStore === undefined ? {} : { journalStore }),
    });
    const planOf = async (select = historyOnly) => {
      const r = await forgetter().plan({ workspaceId: ws, incarnationId: generateTypedId("incarnation"), select });
      if (r.status !== "planned") throw new Error(`not planned: ${JSON.stringify(r)}`);
      return r.plan;
    };
    const revoke = (key: { workspaceId: string; historyBindingId: string }, revocationEpoch = 2) =>
      open().grants.revokeGrant({ ...key, grantId: gid, revocationEpoch });
    const refusal = async () => forgetter().plan({ workspaceId: ws, incarnationId: generateTypedId("incarnation"), select: historyOnly });

    it("refuses while the grant is not revoked, live or expired", async () => {
      const { key } = await activate();
      await install(key, { expiresAt: iso(10) });
      const blocked = { status: "blocked", reason: "GRANT_NOT_REVOKED", targets: [`history/${key.historyBindingId}/grant`] };
      expect(await refusal()).toEqual(blocked);
      clock = new Date(iso(11));
      await open().grants.enforce(key);
      expect(await refusal()).toEqual(blocked);
      // Other categories do not need the grant revoked, and name it as retained.
      const other = createWorkspaceForgetter({ root: home, now: () => clock, authorize: () => true });
      const store = createRecordStore({ root: home });
      const viewId = generateTypedId("view");
      await store.write(`workspaces/${ws}/views/${viewId}.json`, { workspaceId: ws, viewId }, { expectedGeneration: 0 });
      const r = await other.plan({ workspaceId: ws, incarnationId: generateTypedId("incarnation"), select: { registry: true, cache: false, history: false } });
      if (r.status !== "planned") throw new Error(JSON.stringify(r));
      expect(r.plan.effects.retainedArtifacts).toContain(`history/${key.historyBindingId}/grant`);
    });

    it("refuses when a grant record cannot be read", async () => {
      const { key } = await activate();
      plant(grantFile(key.historyBindingId), "{not json");
      expect(await refusal()).toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: [`history/${key.historyBindingId}/grant`] });
    });

    it("keeps and discloses a revoked grant, so tracking again needs a newer epoch", async () => {
      const { key } = await activate();
      await install(key);
      await revoke(key);
      const p = await planOf();
      expect(p.effects.targets).not.toContain(`history/${key.historyBindingId}/grant`);
      expect(p.effects.retainedArtifacts).toContain(`history/${key.historyBindingId}/grant`);
      expect(p.residualRecords).toContainEqual({ kind: "maintenance-grant", retentionDays: 0, containsAbsolutePaths: false });
      expect(p.residualRecords.map((r) => r.kind)).not.toContain("unrecognized-record");
      expect(await forgetter().commit({ plan: p, idempotencyKey: "f" })).toMatchObject({ status: "committed" });
      expect(await open().bindings.query(key)).toEqual({ status: "absent" });

      await activate("durable-grant", { historyBindingId: key.historyBindingId });
      // The first tick pauses it, because the revoked record is still there: it needs a new grant and a resume.
      expect((await queryOf(key)).binding.lifecycle).toBe("active");
      expect(await open().grants.enforce(key)).toEqual({ outcome: "paused" });
      expect(await codeOf(open().grants.update({ ...key, update: later(5) }))).toBe("GRANT_REVOKED");
      expect(await codeOf(install(key, { revocationEpoch: 2 }))).toBe("STALE_EPOCH");
      expect(await codeOf(install(key, { revocationEpoch: 3 }))).toBe("none");
      expect((await queryOf(key)).binding.lifecycle).toBe("paused");
    });

    it("refuses the commit when a grant was installed after the plan", async () => {
      const { key } = await activate();
      await install(key);
      await revoke(key);
      const p = await planOf();
      await install(key, { revocationEpoch: 3 });
      expect(await forgetter().commit({ plan: p, idempotencyKey: "f" }))
        .toEqual({ status: "refused", reason: "OPERATION_PLAN_STALE", changed: ["grant:not-revoked"] });
      expect((await queryOf(key)).status).toBe("readable");
    });

    it("keeps an install out from the commit's check through the last deletion", async () => {
      const { key } = await activate();
      await install(key);
      await revoke(key);
      const p = await planOf();
      const seen: string[] = [];
      const f = forgetter({ beforeFenceBump: async () => { seen.push(await renewDuring(key, 3)); }, beforeRemove: async () => { seen.push(await renewDuring(key, 3)); } });
      expect(await f.commit({ plan: p, idempotencyKey: "f" })).toMatchObject({ status: "committed" });
      expect(seen).toEqual(["waiting", ...p.effects.targets.map(() => "waiting")]);
      expect(await codeOf(install(key, { revocationEpoch: 3 }))).toBe("NOT_REGISTERED");
      expect(await open().grants.grant(key)).toMatchObject({ state: "revoked" });
    });

    it("does not finish a crashed forget once a grant was installed again", async () => {
      const { key } = await activate();
      await install(key);
      await revoke(key);
      const p = await planOf();
      const base = createRecordStore({ root: home });
      let writes = 0;
      const crashing: RecordStore = {
        ...base,
        read: base.read.bind(base),
        write: (r, data, opts) => {
          writes += 1;
          return writes >= 2 ? Promise.reject(new Error("simulated crash")) : base.write(r, data, opts);
        },
      };
      await expect(forgetter({ afterFenceBump: () => { throw new Error("simulated crash"); } }, crashing).commit({ plan: p, idempotencyKey: "f" })).rejects.toThrow("simulated crash");
      await install(key, { revocationEpoch: 3 });
      expect((await forgetter().reconcile()).quarantined).toHaveLength(1);
      expect((await queryOf(key)).status).toBe("readable");
    });

    for (const [name, act] of [
      ["an enforce", async (key: { workspaceId: string; historyBindingId: string }) => { await open().grants.enforce(key); }],
      ["a repeated revoke", (key: { workspaceId: string; historyBindingId: string }) => revoke(key)],
    ] as const) {
      it(`never leaves a paused binding without what it depends on when ${name} lands during the deletion`, async () => {
        const { key, binding } = await activate();
        await install(key);
        // An interrupted revocation leaves the binding active; exclusion lets forget plan it.
        const crashing = open({ afterRevokeRecorded: () => Promise.reject(new Error("crash")) });
        await expect(crashing.grants.revokeGrant({ ...key, grantId: gid, revocationEpoch: 2 })).rejects.toThrow("crash");
        const repos = createRecordRepositories(createRecordStore({ root: home }));
        await repos.exclusions.exclude(ws);
        const target = `history/${key.historyBindingId}/binding`;
        const f = forgetter({ beforeRemove: async (t) => { if (t === target) await act(key); } });
        const p = await planOf();
        const files = [
          `workspaces/${ws}/maintenance/${key.historyBindingId}.json`, `workspaces/${ws}/history/${key.historyBindingId}/store.json`,
          `workspaces/${ws}/consent-authority/${binding.consentAuthorityRecordId}.json`, `history-stores/${binding.historyStoreId}.json`,
        ].map((rel) => path.join(home, rel));
        expect(p.effects.targets).toHaveLength(files.length + 1);
        const r = await f.commit({ plan: p, idempotencyKey: "f" });
        if (r.status !== "partial") throw new Error(JSON.stringify(r));
        expect([...r.failed].sort()).toEqual([...p.effects.targets].sort());
        expect(files.map((file) => fs.existsSync(file))).toEqual([true, true, true, true]);
        expect((await queryOf(key)).binding.lifecycle).toBe("paused");
        expect(await open().bindings.storeOwner(binding.historyStoreId)).toEqual({ status: "bound", ...key });
        // A fresh plan finishes the job.
        expect(await forgetter().commit({ plan: await planOf(), idempotencyKey: "f2" })).toMatchObject({ status: "committed" });
        expect(await open().bindings.storeOwner(binding.historyStoreId)).toEqual({ status: "free" });
      });
    }
  });

  describe("a resume that crashed after writing the binding active", () => {
    async function crashedResume(expiresAt: string) {
      const { key } = await activate();
      await install(key, { expiresAt });
      await open().pr.pause(key);
      const { bindingGeneration } = await open().pr.status(key);
      await open().bindings.resume(key);
      const operationId = operationIdFor("crashed");
      await createRecordStore({ root: home }).write(`journal/${operationId}.json`, {
        operationId, idempotencyKey: "crashed", planId: "op_x", planDigest: "d",
        fence: { resource: `history-binding/${ws}/${key.historyBindingId}`, generation: bindingGeneration },
        subject: { operation: "resume", historyBindingId: key.historyBindingId }, state: "prepared", attempts: 1,
      }, { expectedGeneration: 0 });
      return { key, operationId };
    }

    it("is recovered as committed while the grant is live", async () => {
      const { key, operationId } = await crashedResume(iso(60));
      expect(await open().pr.reconcile()).toMatchObject({ committed: [operationId], aborted: [], quarantined: [] });
      expect((await queryOf(key)).binding.lifecycle).toBe("active");
    });

    it("is not recovered as committed once the grant lapsed: the binding is paused", async () => {
      const { key, operationId } = await crashedResume(iso(10));
      clock = new Date(iso(10));
      expect(await open().pr.reconcile()).toMatchObject({ committed: [], aborted: [operationId], quarantined: [] });
      expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
    });

    it("stays pending while the dead process's grant lock is fresh, and is settled once it is stale", async () => {
      const { key, operationId } = await crashedResume(iso(10));
      clock = new Date(iso(10));
      const lock = path.join(home, "workspaces", ws, "maintenance-grant-locks", `${key.historyBindingId}.json.lock`);
      plant(lock, "dead-owner");
      const impatient = createActivationService({ root: home, now: () => clock, lockWaitMs: 20 });
      expect(await impatient.reconcile()).toEqual({ committed: [], aborted: [], quarantined: [], corrupt: [], pending: [operationId] });
      const stale = new Date(Date.now() - 31_000);
      fs.utimesSync(lock, stale, stale);
      expect(await impatient.reconcile()).toEqual({ committed: [], aborted: [operationId], quarantined: [], corrupt: [] });
      expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
    });

    for (const [name, damage] of [
      ["absent", (file: string) => { fs.rmSync(file); }],
      ["quarantined", (file: string) => { fs.writeFileSync(file, "{not json", { mode: 0o600 }); }],
      ["another binding's", (file: string) => {
        const envelope = JSON.parse(fs.readFileSync(file, "utf8")) as { data: Record<string, unknown> };
        envelope.data["historyBindingId"] = generateTypedId("historyBinding");
        fs.writeFileSync(file, JSON.stringify(envelope), { mode: 0o600 });
      }],
    ] as const) {
      it(`is not recovered as committed when the registration is ${name}: the binding is paused`, async () => {
        const { key, operationId } = await crashedResume(iso(60));
        damage(path.join(home, "workspaces", ws, "maintenance", `${key.historyBindingId}.json`));
        expect(await open().pr.reconcile()).toMatchObject({ committed: [], aborted: [operationId], quarantined: [] });
        expect((await queryOf(key)).binding.lifecycle).toBe("paused");
      });
    }

    it.skipIf(process.platform === "win32")("pauses the binding when the grant cannot be read", async () => {
      const { key, operationId } = await crashedResume(iso(60));
      fs.chmodSync(grantFile(key.historyBindingId), 0o644);
      expect(await open().activation.reconcile()).toMatchObject({ committed: [], quarantined: [operationId] });
      expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
    });
  });

  describe("a grant that fails verification after resume wrote the binding", () => {
    async function resumeWith(key: { workspaceId: string; historyBindingId: string }, seams: PauseResumeSeams, idempotencyKey = "r") {
      const { bindingGeneration } = await open().pr.status(key);
      const r = buildOperationPlan({
        operation: "track", workspaceId: ws, incarnationId: generateTypedId("incarnation"),
        createdAt: "2026-06-19T00:00:00.000Z", expiresAt: "2026-06-19T09:00:00.000Z",
        preconditions: { historyBindingId: key.historyBindingId, bindingGeneration },
        effects: { targets: ["docs/"], writeTargets: ["docs/"], targetRepoMutation: false, retainedArtifacts: [] },
        residualRecords: [], approval: {},
      });
      if (!r.ok) throw new Error(r.reason);
      return createPauseResumeService({ root: home, now: () => clock, seams }).resume({ ...key, idempotencyKey, plan: r.plan });
    }
    /** Runs once, right after the binding was written active and its consent rechecked. */
    const afterActiveWrite = (act: () => void): NonNullable<PauseResumeSeams["onConsentCheck"]> => ({ phase, call }) => {
      if (phase === "after" && call === 2) act();
      return Promise.resolve();
    };

    it.skipIf(process.platform === "win32")("pauses the binding again when the grant cannot be read", async () => {
      const { key, binding } = await activate();
      await install(key);
      await open().pr.pause(key);
      const refused = await resumeWith(key, { onConsentCheck: afterActiveWrite(() => { fs.chmodSync(grantFile(binding.historyBindingId), 0o644); }) });
      expect(refused).toMatchObject({ status: "refused", reason: "APPLY_FAILED", detail: expect.stringMatching(/non-private record file/) });
      expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
      fs.chmodSync(grantFile(binding.historyBindingId), 0o600);
      expect(await resumeWith(key, {}, "r2")).toMatchObject({ status: "committed" });
    });

    it("pauses the binding again when the grant lapsed, and keeps a renewal out until it has", async () => {
      const { key } = await activate();
      await install(key, { expiresAt: iso(10) });
      await open().pr.pause(key);
      const seen: string[] = [];
      const refused = await resumeWith(key, {
        onConsentCheck: afterActiveWrite(() => { clock = new Date(iso(10)); }),
        beforeGrantPause: async () => { seen.push(await renewDuring(key, 1)); },
      });
      expect(refused).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
      expect(seen).toEqual(["waiting"]);
      expect(await open().grants.grant(key)).toMatchObject({ state: "expired", grantId: gid });
      expect((await queryOf(key)).binding).toMatchObject({ lifecycle: "paused", pauseReason: "authority-expired" });
    });
  });

  it("resumes a paused durable-grant binding only with a live grant", async () => {
    const { key } = await activate();
    await install(key, { expiresAt: iso(10) });
    clock = new Date(iso(11));
    await open().grants.enforce(key);
    let tries = 0;
    const resumePlan = async (): Promise<{ idempotencyKey: string; plan: ReturnType<typeof mk> }> => {
      const { bindingGeneration } = await open().pr.status(key);
      tries += 1;
      return { idempotencyKey: `r-${String(tries)}`, plan: mk(bindingGeneration) };
    };
    const mk = (bindingGeneration: number) => {
      const r = buildOperationPlan({
        operation: "track", workspaceId: ws, incarnationId: generateTypedId("incarnation"),
        createdAt: "2026-06-19T00:00:00.000Z", expiresAt: "2026-06-19T09:00:00.000Z",
        preconditions: { historyBindingId: key.historyBindingId, bindingGeneration },
        effects: { targets: ["docs/"], writeTargets: ["docs/"], targetRepoMutation: false, retainedArtifacts: [] },
        residualRecords: [], approval: {},
      });
      if (!r.ok) throw new Error(r.reason);
      return r.plan;
    };
    const attempt = async () => {
      const p = await resumePlan();
      return open().pr.resume({ ...key, ...p });
    };
    const generationBefore = (await open().pr.status(key)).bindingGeneration;
    expect(await attempt()).toMatchObject({ status: "refused", detail: expect.stringMatching(/grant/i) });
    // Refused before any write: the binding record was never resumed and re-paused.
    expect((await open().pr.status(key)).bindingGeneration).toBe(generationBefore);
    expect((await queryOf(key)).binding.lifecycle).toBe("paused");
    await install(key, { expiresAt: iso(60), revocationEpoch: 1 });
    expect(await attempt()).toMatchObject({ status: "committed" });
    expect((await queryOf(key)).binding.lifecycle).toBe("active");
  });
});
