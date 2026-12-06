import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOperationPlan, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createActivationService, type ActivationInput } from "../../../src/mcp/activation.js";
import { createConsentAuthority } from "../../../src/mcp/consent-authority.js";
import { createHistoryBindingService } from "../../../src/mcp/history-binding.js";
import { operationIdFor } from "../../../src/mcp/mutation-journal.js";
import { createPauseResumeService, type PauseResumeSeams } from "../../../src/mcp/pause-resume.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

describe("pause and resume", () => {
  let tmp: string;
  let home: string;
  let clock: Date;
  const ws = generateTypedId("workspace");

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-pr-")));
    home = path.join(tmp, "home");
    clock = new Date("2026-06-19T00:30:00.000Z");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const open = (seams?: PauseResumeSeams) => {
    const store = createRecordStore({ root: home });
    const repos = createRecordRepositories(store);
    const consent = createConsentAuthority({ store, repos, now: () => clock });
    return {
      store, consent,
      bindings: createHistoryBindingService(repos, () => clock, consent.gate),
      activation: createActivationService({ root: home, now: () => clock }),
      pr: createPauseResumeService({ root: home, now: () => clock, ...(seams === undefined ? {} : { seams }) }),
    };
  };

  const plan = (key: { historyBindingId: string }, bindingGeneration: number, over: { operation?: string; workspaceId?: string; expiresAt?: string } = {}): OperationPlan => {
    const r = buildOperationPlan({
      operation: over.operation ?? "track",
      workspaceId: over.workspaceId ?? ws,
      incarnationId: generateTypedId("incarnation"),
      createdAt: "2026-06-19T00:00:00.000Z",
      expiresAt: over.expiresAt ?? "2026-06-19T01:00:00.000Z",
      preconditions: { historyBindingId: key.historyBindingId, bindingGeneration },
      effects: { targets: ["docs/"], writeTargets: ["docs/"], targetRepoMutation: false, retainedArtifacts: [] },
      residualRecords: [],
      approval: {},
    });
    if (!r.ok) throw new Error(r.reason);
    return r.plan;
  };

  const activation = (over: Partial<ActivationInput["binding"]> = {}): ActivationInput => ({
    idempotencyKey: `act-${generateTypedId("historyBinding")}`,
    plan: plan({ historyBindingId: "x" }, 0),
    maintenanceMode: "session-bound",
    binding: {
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
    },
  });
  const keyOf = (a: ActivationInput) => ({ workspaceId: a.binding.workspaceId, historyBindingId: a.binding.historyBindingId });
  const maintenanceFile = (a: ActivationInput) =>
    path.join(home, "workspaces", ws, "maintenance", `${a.binding.historyBindingId}.json`);
  const bindingFile = (a: ActivationInput) =>
    path.join(home, "workspaces", ws, "history-bindings", `${a.binding.historyBindingId}.json`);

  /** An activated, paused binding and a track plan citing its current generation. */
  const paused = async (over: Partial<ActivationInput["binding"]> = {}) => {
    const a = activation(over);
    const o = open();
    const done = await o.activation.activate(a);
    expect(done.status).toBe("committed");
    await o.pr.pause(keyOf(a));
    const { bindingGeneration } = await o.pr.status(keyOf(a));
    // One plan per key: a retried key presents the same plan, as a real caller would.
    const plans = new Map<string, OperationPlan>();
    return { a, o, bindingGeneration, resume: (key: string, p?: OperationPlan) => {
      const chosen = p ?? plans.get(key) ?? plan(keyOf(a), bindingGeneration);
      plans.set(key, chosen);
      return { ...keyOf(a), idempotencyKey: key, plan: chosen };
    } };
  };

  it("pauses to a frozen readable history that survives a restart", async () => {
    const a = activation();
    const o = open();
    await o.activation.activate(a);
    await o.bindings.update(keyOf(a), { watermark: { observedAt: "2026-06-19T00:45:00.000Z", commit: "def456" }, coverage: a.binding.coverage });
    await o.pr.pause(keyOf(a));
    const fresh = open();
    expect(await fresh.pr.status(keyOf(a))).toMatchObject({
      binding: { status: "readable", frozen: true, binding: { lifecycle: "paused", pauseReason: "operator", watermark: { commit: "def456" } } },
      maintenance: "registered",
      maintaining: false,
    });
  });

  it("pauses idempotently, including concurrent callers", async () => {
    const a = activation();
    await open().activation.activate(a);
    await Promise.all(Array.from({ length: 6 }, () => open().pr.pause(keyOf(a))));
    await open().pr.pause(keyOf(a));
    const s = await open().pr.status(keyOf(a));
    expect(s.binding).toMatchObject({ status: "readable", frozen: true, binding: { pauseReason: "operator" } });
  });

  it("keeps a stronger pause reason when an operator pauses again", async () => {
    const a = activation();
    const o = open();
    await o.activation.activate(a);
    await o.consent.revoke({ workspaceId: ws, consentAuthorityRecordId: a.binding.consentAuthorityRecordId });
    await o.pr.pause(keyOf(a));
    expect((await o.pr.status(keyOf(a))).binding).toMatchObject({ binding: { pauseReason: "consent-revoked" } });
  });

  it("refuses to pause an absent binding", async () => {
    await expect(open().pr.pause({ workspaceId: ws, historyBindingId: generateTypedId("historyBinding") })).rejects.toThrow();
  });

  it("resumes with valid consent and a current plan, and replays the key", async () => {
    const p = await paused();
    const first = await open().pr.resume(p.resume("go"));
    expect(first).toMatchObject({ status: "committed", replayed: false });
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({
      binding: { status: "readable", frozen: false, binding: { lifecycle: "active" } },
      maintaining: true,
    });
    const before = fs.readFileSync(bindingFile(p.a), "utf8");
    expect(await open().pr.resume(p.resume("go"))).toMatchObject({ status: "committed", replayed: true });
    expect(fs.readFileSync(bindingFile(p.a), "utf8")).toBe(before);
  });

  it("rechecks consent on resume: a revoked authority refuses and the binding stays paused", async () => {
    const p = await paused();
    await p.o.consent.revoke({ workspaceId: ws, consentAuthorityRecordId: p.a.binding.consentAuthorityRecordId });
    const gen = (await open().pr.status(keyOf(p.a))).bindingGeneration;
    const res = await open().pr.resume(p.resume("revoked", plan(keyOf(p.a), gen)));
    expect(res).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({ binding: { frozen: true }, maintaining: false });
  });

  it("refuses to resume when the consent authority record is missing", async () => {
    const p = await paused();
    const dir = path.join(home, "workspaces", ws, "consent-authority");
    fs.rmSync(dir, { recursive: true, force: true });
    const res = await open().pr.resume(p.resume("missing"));
    expect(res).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect((await open().pr.status(keyOf(p.a))).maintaining).toBe(false);
  });

  it("refuses a plan built before a later change to the binding", async () => {
    const p = await paused();
    await p.o.bindings.resume(keyOf(p.a));
    await p.o.pr.pause(keyOf(p.a)); // generation moved on
    const res = await open().pr.resume(p.resume("old"));
    expect(res).toMatchObject({ status: "refused", reason: "FENCE_STALE" });
    expect((await open().pr.status(keyOf(p.a))).maintaining).toBe(false);
  });

  it("refuses an expired plan, a non-track plan, a plan for another workspace and a plan for another binding", async () => {
    const p = await paused();
    const k = keyOf(p.a);
    const g = p.bindingGeneration;
    expect(await open().pr.resume(p.resume("e", plan(k, g, { expiresAt: "2026-06-19T00:30:00.000Z" })))).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
    await expect(open().pr.resume(p.resume("o", plan(k, g, { operation: "include" })))).rejects.toThrow(/track/);
    await expect(open().pr.resume(p.resume("w", plan(k, g, { workspaceId: generateTypedId("workspace") })))).rejects.toThrow(/workspace/);
    await expect(open().pr.resume(p.resume("b", plan({ historyBindingId: generateTypedId("historyBinding") }, g)))).rejects.toThrow(/binding/);
    expect((await open().pr.status(k)).maintaining).toBe(false);
  });

  it("refuses a plan whose generation is not an integer", async () => {
    const p = await paused();
    const bad = plan(keyOf(p.a), p.bindingGeneration);
    const tampered = { ...bad, preconditions: { ...bad.preconditions, bindingGeneration: String(p.bindingGeneration) } };
    await expect(open().pr.resume(p.resume("s", tampered))).rejects.toThrow();
  });

  it("refuses inherited plan preconditions and non-string ids", async () => {
    const p = await paused();
    const base = plan(keyOf(p.a), p.bindingGeneration);
    const inherited = Object.create({ historyBindingId: p.a.binding.historyBindingId, bindingGeneration: p.bindingGeneration }) as typeof base.preconditions;
    await expect(open().pr.resume(p.resume("inh", { ...base, preconditions: inherited }))).rejects.toThrow(/cite/);
    await expect(open().pr.resume({ ...p.resume("ids"), historyBindingId: 7 as never })).rejects.toThrow(/Malformed/);
    await expect(open().pr.resume({ ...p.resume("ids2"), workspaceId: {} as never })).rejects.toThrow(/Malformed/);
    await expect(open().pr.pause({ workspaceId: ws, historyBindingId: ["x"] as never })).rejects.toThrow(/Malformed/);
    expect((await open().pr.status(keyOf(p.a))).maintaining).toBe(false);
  });

  it("applies one resume under concurrent callers of one key", async () => {
    const p = await paused();
    const results = await Promise.all(Array.from({ length: 6 }, () => open().pr.resume(p.resume("same"))));
    expect(results.filter((r) => r.status === "committed" && !r.replayed)).toHaveLength(1);
    for (const r of results) if (r.status === "refused") expect(["IN_PROGRESS", "FENCE_STALE"]).toContain(r.reason);
    expect((await open().pr.status(keyOf(p.a))).maintaining).toBe(true);
  });

  it("lets a pause that lands between the consent check and the write win", async () => {
    const p = await paused();
    let fired = 0;
    const racing = open({ onConsentCheck: async ({ phase, call }) => {
      fired += 1;
      // A stronger pause lands after the first consent check passed: the write must lose.
      if (phase === "after" && call === 1) await p.o.bindings.pause(keyOf(p.a), "consent-revoked");
    } });
    const res = await racing.pr.resume(p.resume("race"));
    expect(fired).toBeGreaterThan(0);
    expect(res).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({ binding: { frozen: true }, maintaining: false });
  });

  it("re-pauses when consent is revoked between the write and the end of resume", async () => {
    const p = await paused();
    let revoked = false;
    const racing = open({ onConsentCheck: async ({ phase, call }) => {
      if (phase === "before" && call === 2) revoked = true;
      if (phase === "before" && call === 2) await p.o.consent.revoke({ workspaceId: ws, consentAuthorityRecordId: p.a.binding.consentAuthorityRecordId });
    } });
    const res = await racing.pr.resume(p.resume("late-revoke"));
    expect(revoked).toBe(true);
    expect(res).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({ binding: { frozen: true }, maintaining: false });
  });

  it("refuses to resume without an intact maintenance registration", async () => {
    const p = await paused();
    fs.rmSync(maintenanceFile(p.a));
    expect(await open().pr.resume(p.resume("nomaint"))).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    fs.mkdirSync(path.dirname(maintenanceFile(p.a)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(maintenanceFile(p.a), "garbage", { mode: 0o600 });
    expect(await open().pr.resume(p.resume("quarantined-maint"))).toMatchObject({ status: "refused" });
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({ maintenance: "quarantined", maintaining: false });
  });

  it("fails closed on a quarantined binding for pause, resume and status", async () => {
    const a = activation();
    await open().activation.activate(a);
    fs.writeFileSync(bindingFile(a), "garbage", { mode: 0o600 });
    await expect(open().pr.pause(keyOf(a))).rejects.toThrow(/quarantin/i);
    await expect(open().pr.resume({ ...keyOf(a), idempotencyKey: "q", plan: plan(keyOf(a), 1) })).rejects.toThrow(/quarantin/i);
    expect((await open().pr.status(keyOf(a))).binding.status).toBe("quarantined");
  });

  it("refuses a lapsed authority, a corrupt binding, and a malformed renewal", async () => {
    const p = await paused({ authorityExpiresAt: "2026-06-19T02:00:00.000Z" });
    await expect(open().pr.resume({ ...p.resume("bad-date"), authorityExpiresAt: "tomorrow" })).rejects.toThrow();
    clock = new Date("2026-06-19T02:00:01.000Z");
    const gen = (await open().pr.status(keyOf(p.a))).bindingGeneration;
    const late = { ...p.resume("lapsed", plan(keyOf(p.a), gen, { expiresAt: "2026-06-19T03:00:00.000Z" })) };
    expect(await open().pr.resume(late)).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    clock = new Date("2026-06-19T00:30:00.000Z");
    await p.o.bindings.markCorrupt(keyOf(p.a));
    const gen2 = (await open().pr.status(keyOf(p.a))).bindingGeneration;
    expect(await open().pr.resume(p.resume("corrupt", plan(keyOf(p.a), gen2)))).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
  });

  it("accepts a renewed authority expiry on resume", async () => {
    const p = await paused({ authorityExpiresAt: "2026-06-19T02:00:00.000Z" });
    const res = await open().pr.resume({ ...p.resume("renew"), authorityExpiresAt: "2026-06-19T09:00:00.000Z" });
    expect(res.status).toBe("committed");
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({ binding: { binding: { authorityExpiresAt: "2026-06-19T09:00:00.000Z" } } });
  });

  it("resuming an active binding is a committed no-op", async () => {
    const a = activation();
    const o = open();
    await o.activation.activate(a);
    const { bindingGeneration } = await o.pr.status(keyOf(a));
    expect(await o.pr.resume({ ...keyOf(a), idempotencyKey: "noop", plan: plan(keyOf(a), bindingGeneration) })).toMatchObject({ status: "committed" });
    expect((await o.pr.status(keyOf(a))).maintaining).toBe(true);
  });

  it("reconciles a prepared resume after a restart by the binding's state", async () => {
    const p = await paused();
    const journalWrite = async (key: string) => {
      const id = operationIdFor(key);
      const pl = plan(keyOf(p.a), p.bindingGeneration);
      await p.o.store.write(`journal/${id}.json`, {
        operationId: id, idempotencyKey: key, planId: pl.planId, planDigest: pl.planDigest,
        fence: { resource: `history-binding/${ws}/${p.a.binding.historyBindingId}`, generation: p.bindingGeneration },
        subject: { operation: "resume", historyBindingId: p.a.binding.historyBindingId },
        state: "prepared", attempts: 1,
      }, { expectedGeneration: 0 });
      return id;
    };
    const stillPaused = await journalWrite("crash-before");
    expect(await open().pr.reconcile()).toMatchObject({ aborted: [stillPaused], committed: [] });
    await p.o.bindings.resume(keyOf(p.a));
    const resumed = await journalWrite("crash-after");
    expect(await open().pr.reconcile()).toMatchObject({ committed: [resumed], aborted: [] });
    fs.writeFileSync(bindingFile(p.a), "garbage", { mode: 0o600 });
    const lost = await journalWrite("crash-unreadable");
    expect(await open().pr.reconcile()).toMatchObject({ quarantined: [lost] });
  });

  it("keeps an in-flight resume from overwriting a repeated operator pause that lands in the window", async () => {
    const p = await paused();
    const racing = open({ onConsentCheck: async ({ phase, call }) => {
      // The binding is already operator-paused, so this pause changes no field; it must still fence the plan.
      if (phase === "after" && call === 1) await open().pr.pause(keyOf(p.a));
    } });
    const res = await racing.pr.resume(p.resume("operator-race"));
    expect(res).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({ binding: { frozen: true }, maintaining: false });
  });

  it("refuses a maintenance registration that belongs to another binding", async () => {
    const p = await paused();
    const other = activation();
    await open().activation.activate(other);
    fs.copyFileSync(maintenanceFile(other), maintenanceFile(p.a));
    expect(await open().pr.resume(p.resume("foreign-maint"))).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await open().pr.status(keyOf(p.a))).toMatchObject({ maintenance: "quarantined", maintaining: false });
  });

  it("reports the generation after an expiry pause the status query applied", async () => {
    const a = activation({ authorityExpiresAt: "2026-06-19T02:00:00.000Z" });
    const o = open();
    await o.activation.activate(a);
    clock = new Date("2026-06-19T02:00:01.000Z");
    const first = await open().pr.status(keyOf(a));
    const second = await open().pr.status(keyOf(a));
    expect(first.binding).toMatchObject({ binding: { pauseReason: "authority-expired" } });
    expect(first.bindingGeneration).toBe(second.bindingGeneration);
  });

  it("quarantines a prepared resume whose active binding is unavailable or missing", async () => {
    const p = await paused();
    await p.o.bindings.resume(keyOf(p.a));
    await p.o.bindings.markUnavailable(keyOf(p.a));
    const journalWrite = async (key: string) => {
      const id = operationIdFor(key);
      const pl = plan(keyOf(p.a), p.bindingGeneration);
      await p.o.store.write(`journal/${id}.json`, {
        operationId: id, idempotencyKey: key, planId: pl.planId, planDigest: pl.planDigest,
        fence: { resource: `history-binding/${ws}/${p.a.binding.historyBindingId}`, generation: p.bindingGeneration },
        subject: { operation: "resume", historyBindingId: p.a.binding.historyBindingId },
        state: "prepared", attempts: 1,
      }, { expectedGeneration: 0 });
      return id;
    };
    const unavailable = await journalWrite("unavailable");
    expect(await open().pr.reconcile()).toMatchObject({ quarantined: [unavailable], aborted: [] });
    fs.rmSync(bindingFile(p.a));
    const missing = await journalWrite("missing");
    expect(await open().pr.reconcile()).toMatchObject({ quarantined: [missing], aborted: [] });
  });

  it("keeps the exit gate over an activated docs-only binding", async () => {
    const a = activation({ authorityExpiresAt: "2026-06-19T02:00:00.000Z" });
    const o = open();
    await o.activation.activate(a);
    await o.pr.pause(keyOf(a));
    expect((await o.pr.status(keyOf(a))).binding).toMatchObject({ frozen: true });
    clock = new Date("2026-06-19T02:00:01.000Z");
    expect((await o.pr.status(keyOf(a))).binding).toMatchObject({ frozen: true, binding: { pauseReason: "operator" } });
  });
});
