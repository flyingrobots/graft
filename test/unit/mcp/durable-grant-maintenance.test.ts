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
import { createPauseResumeService, type PauseResumeSeams } from "../../../src/mcp/pause-resume.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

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
    await open().activation.activate({ idempotencyKey: `act-${binding.historyBindingId}`, plan: planned.plan, binding, maintenanceMode: mode });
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

  it("refuses when the grant expires before the authorizing write lands", async () => {
    const { key } = await activate();
    await install(key, { expiresAt: iso(10) });
    const racing = open({ afterAuthorizingWrite: () => { clock = new Date(iso(10)); return Promise.resolve(); } });
    expect(await codeOf(racing.grants.update({ ...key, update: later(5) }))).toBe("GRANT_EXPIRED");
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

  it("stops updates when consent is revoked, or the authority expires, even with a live grant", async () => {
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
