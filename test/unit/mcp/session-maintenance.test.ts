import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOperationPlan } from "../../../src/contracts/operation-plan.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createActivationService, type MaintenanceMode } from "../../../src/mcp/activation.js";
import { createConsentAuthority } from "../../../src/mcp/consent-authority.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { SessionMaintenanceError, createSessionMaintenance } from "../../../src/mcp/session-maintenance.js";

describe("session-bound maintenance", () => {
  let tmp: string;
  let home: string;
  let clock: Date;
  const ws = generateTypedId("workspace");
  const sid = "session_one";

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-sm-")));
    home = path.join(tmp, "home");
    clock = new Date("2026-06-19T00:30:00.000Z");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const iso = (minutes: number): string => new Date(clock.getTime() + minutes * 60_000).toISOString();

  const open = (hooks?: { afterSessionRead?: () => Promise<void>; afterAuthorizingWrite?: () => Promise<void> }) => {
    const store = createRecordStore({ root: home });
    const repos = createRecordRepositories(store);
    const consent = createConsentAuthority({ store, repos, now: () => clock });
    return {
      bindings: createHistoryBindingService(repos, () => clock, consent.gate),
      activation: createActivationService({ root: home, now: () => clock }),
      sessions: createSessionMaintenance({ root: home, now: () => clock, ...(hooks === undefined ? {} : { hooks }) }),
    };
  };

  async function activate(mode: MaintenanceMode = "session-bound", over: Partial<HistoryBindingInput> = {}) {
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
      operation: "track",
      workspaceId: ws,
      incarnationId: binding.incarnationId,
      createdAt: "2026-06-19T00:00:00.000Z",
      expiresAt: "2026-06-19T01:00:00.000Z",
      preconditions: { grantEpoch: 1 },
      effects: { targets: ["docs/"], writeTargets: ["docs/"], targetRepoMutation: false, retainedArtifacts: [] },
      residualRecords: [],
      approval: {},
    });
    if (!planned.ok) throw new Error(planned.reason);
    await open().activation.activate({ idempotencyKey: "k", plan: planned.plan, binding, maintenanceMode: mode });
    return { binding, key: { workspaceId: ws, historyBindingId: binding.historyBindingId } };
  }

  const later = (minutes: number) => ({
    watermark: { observedAt: iso(minutes), commit: `c${String(minutes)}` },
    coverage: { basis: "git-history", continuity: "continuous" } as const,
  });
  const watermarkOf = async (key: { workspaceId: string; historyBindingId: string }) => {
    const q = await open().bindings.query(key);
    if (q.status !== "readable") throw new Error(`unexpected ${q.status}`);
    return q.binding.watermark.observedAt;
  };
  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try { await p; } catch (e: unknown) { return e instanceof SessionMaintenanceError ? e.code : `other:${String(e)}`; }
    return "none";
  };
  const sessionFile = (hb: string) => path.join(home, "workspaces", ws, "maintenance-sessions", `${hb}.json`);
  const plant = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
  };

  it("updates history while a session is open and keeps it across a restart", async () => {
    const { key } = await activate();
    await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    await open().sessions.update({ ...key, sessionId: sid, update: later(5) });
    expect(await watermarkOf(key)).toBe(iso(5));
    await open().sessions.update({ ...key, sessionId: sid, update: later(6) });
    expect(await watermarkOf(key)).toBe(iso(6));
    expect(await open().sessions.session(key)).toMatchObject({ state: "open", sessionId: sid });
  });

  it("refuses an update without any session", async () => {
    const { key } = await activate();
    const before = await watermarkOf(key);
    expect(await codeOf(open().sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("NO_SESSION");
    expect(await watermarkOf(key)).toBe(before);
    expect(await open().sessions.session(key)).toEqual({ state: "none" });
  });

  it("refuses an update from a closed, expired or different session", async () => {
    const { key } = await activate();
    const before = await watermarkOf(key);
    const o = open();
    await o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(10) });
    expect(await codeOf(o.sessions.update({ ...key, sessionId: "session_two", update: later(5) }))).toBe("SESSION_MISMATCH");
    clock = new Date(iso(11));
    expect(await codeOf(o.sessions.update({ ...key, sessionId: sid, update: later(12) }))).toBe("SESSION_EXPIRED");
    expect(await o.sessions.session(key)).toMatchObject({ state: "expired" });
    clock = new Date("2026-06-19T00:30:00.000Z");
    await o.sessions.closeSession({ ...key, sessionId: sid });
    expect(await codeOf(o.sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("SESSION_CLOSED");
    expect(await watermarkOf(key)).toBe(before);
  });

  it("validates the update payload before the authorizing session write", async () => {
    const { key, binding } = await activate();
    await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    const sequenceOf = (): unknown => (JSON.parse(fs.readFileSync(sessionFile(binding.historyBindingId), "utf8")) as { data: { sequence: unknown } }).data.sequence;
    const before = sequenceOf();
    const bad = { watermark: { observedAt: "not-a-time", commit: "c1" }, coverage: later(5).coverage };
    await expect(open().sessions.update({ ...key, sessionId: sid, update: bad })).rejects.toThrow();
    await expect(open().sessions.update({ ...key, sessionId: sid, update: undefined as never })).rejects.toThrow();
    expect(sequenceOf()).toBe(before);
  });

  it("keeps frozen history readable after the session ends", async () => {
    const { key } = await activate();
    const o = open();
    await o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    await o.sessions.update({ ...key, sessionId: sid, update: later(5) });
    await o.sessions.closeSession({ ...key, sessionId: sid });
    await o.bindings.pause(key);
    expect(await o.bindings.query(key)).toMatchObject({ status: "readable", frozen: true, binding: { watermark: { observedAt: iso(5) } } });
  });

  it("refuses to hold a durable-grant registration", async () => {
    const { key } = await activate("durable-grant");
    expect(await codeOf(open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) }))).toBe("WRONG_MODE");
    expect(await codeOf(open().sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("WRONG_MODE");
  });

  it("refuses without a maintenance registration and fails closed on a quarantined one", async () => {
    const { key, binding } = await activate();
    const reg = path.join(home, "workspaces", ws, "maintenance", `${binding.historyBindingId}.json`);
    const saved = fs.readFileSync(reg, "utf8");
    fs.rmSync(reg);
    expect(await codeOf(open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) }))).toBe("NOT_REGISTERED");
    fs.writeFileSync(reg, "{not json", { mode: 0o600 });
    expect(await codeOf(open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) }))).toBe("QUARANTINED");
    fs.writeFileSync(reg, saved, { mode: 0o600 });
  });

  it("refuses to open on a paused binding, and updates stop at authority expiry even with an open session", async () => {
    const { key } = await activate("session-bound", { authorityExpiresAt: iso(20) });
    const o = open();
    await o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(60) });
    clock = new Date(iso(21));
    await expect(o.sessions.update({ ...key, sessionId: sid, update: later(22) })).rejects.toThrow(/paused|expired/i);
    expect(await codeOf(o.sessions.openSession({ ...key, sessionId: "session_two", expiresAt: iso(60) }))).toBe("BINDING_NOT_ACTIVE");
  });

  it("lets one live session hold a binding, renews the same session and replaces a closed one", async () => {
    const { key } = await activate();
    const o = open();
    await o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(10) });
    expect(await codeOf(o.sessions.openSession({ ...key, sessionId: "session_two", expiresAt: iso(10) }))).toBe("SESSION_HELD");
    await o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(40) });
    expect(await o.sessions.session(key)).toMatchObject({ state: "open", sessionId: sid, expiresAt: iso(40) });
    await o.sessions.closeSession({ ...key, sessionId: sid });
    await o.sessions.openSession({ ...key, sessionId: "session_two", expiresAt: iso(10) });
    expect(await o.sessions.session(key)).toMatchObject({ state: "open", sessionId: "session_two" });
    expect(await codeOf(o.sessions.closeSession({ ...key, sessionId: sid }))).toBe("SESSION_MISMATCH");
  });

  it("gives exactly one of two concurrent openers the binding", async () => {
    const { key } = await activate();
    const results = await Promise.all(["session_aaa", "session_bbb", "session_ccc"].map((id) =>
      codeOf(open().sessions.openSession({ ...key, sessionId: id, expiresAt: iso(30) }))));
    expect(results.filter((r) => r === "none")).toHaveLength(1);
    expect(results.filter((r) => r === "SESSION_HELD")).toHaveLength(2);
  });

  it("refuses an update whose session closes between the read and the authorization", async () => {
    const { key } = await activate();
    const before = await watermarkOf(key);
    await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    let fired = 0;
    const racing = open({
      afterSessionRead: async () => {
        fired += 1;
        if (fired === 1) await open().sessions.closeSession({ ...key, sessionId: sid });
      },
    });
    expect(await codeOf(racing.sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("SESSION_CLOSED");
    expect(fired).toBe(2);
    expect(await watermarkOf(key)).toBe(before);
  });

  it("fails closed on a damaged, foreign-keyed or malformed session record", async () => {
    const { key, binding } = await activate();
    const good = {
      schemaVersion: 1, workspaceId: ws, historyBindingId: binding.historyBindingId, sessionId: sid,
      state: "open", authorizedAt: iso(0), expiresAt: iso(30), sequence: 0,
    };
    const envelope = (data: unknown): string => JSON.stringify({ schemaVersion: 1, generation: 1, data });
    const variants: Record<string, string> = {
      garbage: "{not json",
      unknownField: envelope({ ...good, extra: 1 }),
      numericSessionId: envelope({ ...good, sessionId: 7 }),
      foreignBinding: envelope({ ...good, historyBindingId: generateTypedId("historyBinding") }),
      foreignWorkspace: envelope({ ...good, workspaceId: generateTypedId("workspace") }),
      missingSequence: envelope({ ...good, sequence: undefined }),
      badState: envelope({ ...good, state: "maybe" }),
    };
    // Control: the same envelope around a well-formed record is trusted, so the variants above fail only for their defect.
    plant(sessionFile(binding.historyBindingId), envelope(good));
    await open().sessions.update({ ...key, sessionId: sid, update: later(5) });
    expect(await watermarkOf(key)).toBe(iso(5));
    for (const [name, content] of Object.entries(variants)) {
      for (const f of fs.existsSync(path.dirname(sessionFile(binding.historyBindingId)))
        ? fs.readdirSync(path.dirname(sessionFile(binding.historyBindingId))) : []) {
        fs.rmSync(path.join(path.dirname(sessionFile(binding.historyBindingId)), f));
      }
      plant(sessionFile(binding.historyBindingId), content);
      expect(await codeOf(open().sessions.update({ ...key, sessionId: sid, update: later(5) })), name).toBe("QUARANTINED");
      expect(await codeOf(open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) })), name).toBe("QUARANTINED");
      expect((await open().sessions.session(key)).state, name).toBe("quarantined");
    }
  });

  it("rejects malformed and inherited input fields", async () => {
    const { key } = await activate();
    const o = open();
    for (const bad of [7, "", "Bad Id", "x", undefined, null]) {
      await expect(o.sessions.openSession({ ...key, sessionId: bad as never, expiresAt: iso(30) })).rejects.toThrow(/session/i);
    }
    await expect(o.sessions.openSession({ ...key, sessionId: sid, expiresAt: "tomorrow" })).rejects.toThrow(/expiresAt/);
    await expect(o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(-1) })).rejects.toThrow(/expiresAt/);
    const inherited = Object.create({ sessionId: sid }) as Record<string, unknown>;
    Object.assign(inherited, key, { expiresAt: iso(30) });
    await expect(o.sessions.openSession(inherited as never)).rejects.toThrow(/session/i);
    await o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    const inheritedUpdate = Object.create({ sessionId: sid }) as Record<string, unknown>;
    Object.assign(inheritedUpdate, key, { update: later(5) });
    await expect(o.sessions.update(inheritedUpdate as never)).rejects.toThrow(/session/i);
  });

  it("applies the payload that was validated even if the caller mutates it during an await", async () => {
    const { key } = await activate();
    await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    const update = later(5);
    const racing = open({
      afterSessionRead: () => {
        (update.watermark as { observedAt: string }).observedAt = "not-a-time";
        (update.coverage as { continuity: string }).continuity = "bogus";
        return Promise.resolve();
      },
    });
    // The mutation lands after validation; the validated copy is what is applied.
    const copy = structuredClone(update);
    await racing.sessions.update({ ...key, sessionId: sid, update });
    expect(await watermarkOf(key)).toBe(copy.watermark.observedAt);
    const q = await open().bindings.query(key);
    expect(q.status === "readable" && q.binding.coverage.continuity).toBe("continuous");
  });

  it("refuses an update whose session expires before the authorizing write lands", async () => {
    const { key } = await activate();
    const before = await watermarkOf(key);
    await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    const racing = open({ afterAuthorizingWrite: () => { clock = new Date(clock.getTime() + 31 * 60_000); return Promise.resolve(); } });
    expect(await codeOf(racing.sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("SESSION_EXPIRED");
    expect(await watermarkOf(key)).toBe(before);
  });

  it("refuses an update when the consent authority is revoked but the binding is still active", async () => {
    const { key, binding } = await activate();
    const before = await watermarkOf(key);
    await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
    // An interrupted revoke: the authority is persisted as revoked, the binding was never paused.
    const repos = createRecordRepositories(createRecordStore({ root: home }));
    const ck = { workspaceId: ws, consentAuthorityRecordId: binding.consentAuthorityRecordId };
    const cur = await repos.consentAuthorities.get(ck);
    if (cur.status !== "ok") throw new Error("setup");
    await repos.consentAuthorities.update(ck, { ...cur.data, state: "revoked", revokedAt: iso(0) }, cur.generation);
    const q = await open().bindings.query(key);
    expect(q.status === "readable" && q.binding.lifecycle).toBe("active");
    expect(await codeOf(open().sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("CONSENT_REVOKED");
    expect(await watermarkOf(key)).toBe(before);
  });

  describe("exclusion fence (G8.1)", () => {
    const exclude = () => createRecordRepositories(createRecordStore({ root: home })).exclusions;

    it("refuses to open a session or update while excluded, and still allows close", async () => {
      const { key } = await activate();
      const o = open();
      await o.sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
      const before = await watermarkOf(key);
      await exclude().exclude(ws);
      expect(await codeOf(o.sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("WORKSPACE_EXCLUDED");
      expect(await codeOf(o.sessions.openSession({ ...key, sessionId: "session_two", expiresAt: iso(30) }))).toBe("WORKSPACE_EXCLUDED");
      expect(await watermarkOf(key)).toBe(before);
      await o.sessions.closeSession({ ...key, sessionId: sid });
      expect(await o.sessions.session(key)).toMatchObject({ state: "closed" });
    });

    it("refuses an update when the exclude lands after the authorizing write and writes no history", async () => {
      const { key } = await activate();
      await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
      const before = await watermarkOf(key);
      const racing = open({ afterAuthorizingWrite: () => exclude().exclude(ws) });
      expect(await codeOf(racing.sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("WORKSPACE_EXCLUDED");
      expect(await watermarkOf(key)).toBe(before);
    });

    it("resumes updates after include because the session was preserved", async () => {
      const { key } = await activate();
      await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
      await exclude().exclude(ws);
      await exclude().include(ws);
      await open().sessions.update({ ...key, sessionId: sid, update: later(5) });
      expect(await watermarkOf(key)).toBe(iso(5));
    });

    it("fails closed when the exclusion registry is unreadable", async () => {
      const { key } = await activate();
      await open().sessions.openSession({ ...key, sessionId: sid, expiresAt: iso(30) });
      plant(path.join(home, "exclusions", "workspaces.json"), "{broken");
      expect(await codeOf(open().sessions.update({ ...key, sessionId: sid, update: later(5) }))).toBe("EXCLUSION_UNREADABLE");
    });
  });
});
