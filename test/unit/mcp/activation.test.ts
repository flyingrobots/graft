import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOperationPlan, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import {
  activationFenceResource,
  createActivationService,
  type ActivationInput,
} from "../../../src/mcp/activation.js";
import { createConsentAuthority } from "../../../src/mcp/consent-authority.js";
import { createHistoryBindingService } from "../../../src/mcp/history-binding.js";
import { operationIdFor } from "../../../src/mcp/mutation-journal.js";
import { createProviderStoreService } from "../../../src/mcp/provider-store.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

describe("transactional activation", () => {
  let tmp: string;
  let home: string;
  let clock: Date;
  const ws = generateTypedId("workspace");

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-act-")));
    home = path.join(tmp, "home");
    clock = new Date("2026-06-19T00:30:00.000Z");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const open = () => {
    const store = createRecordStore({ root: home });
    const repos = createRecordRepositories(store);
    const consent = createConsentAuthority({ store, repos, now: () => clock });
    const bindings = createHistoryBindingService(repos, () => clock, consent.gate);
    return {
      store, repos, consent, bindings,
      providers: createProviderStoreService({ root: home }),
      activation: createActivationService({ root: home, now: () => clock }),
      journalRecord: async (key: string) => {
        const read = await store.read(`journal/${operationIdFor(key)}.json`, (v): v is Record<string, unknown> => typeof v === "object");
        return read.status === "ok" ? read.data : undefined;
      },
    };
  };

  const makePlan = (): OperationPlan => {
    const r = buildOperationPlan({
      operation: "track",
      workspaceId: ws,
      incarnationId: generateTypedId("incarnation"),
      createdAt: "2026-06-19T00:00:00.000Z",
      expiresAt: "2026-06-19T01:00:00.000Z",
      preconditions: { grantEpoch: 1 },
      effects: { targets: ["docs/"], writeTargets: ["docs/"], targetRepoMutation: false, retainedArtifacts: [] },
      residualRecords: [],
      approval: {},
    });
    if (!r.ok) throw new Error(r.reason);
    return r.plan;
  };

  const request = (over: Partial<ActivationInput["binding"]> = {}, key = "key-1", plan = makePlan()): ActivationInput => ({
    idempotencyKey: key,
    plan,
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
  /** The immutable binding fields execute records as the operation's subject. */
  const subjectOf = (r: ActivationInput): unknown => {
    const plain = JSON.parse(JSON.stringify(r.binding)) as Record<string, unknown>;
    const mutable = ["watermark", "coverage", "authorityExpiresAt", "consentAuditReceiptId"];
    return Object.fromEntries(Object.entries(plain).filter(([k]) => !mutable.includes(k)));
  };
  const keyOf = (r: ActivationInput) => ({ workspaceId: r.binding.workspaceId, historyBindingId: r.binding.historyBindingId });
  const maintenanceFile = (r: ActivationInput) =>
    path.join(home, "workspaces", ws, "maintenance", `${r.binding.historyBindingId}.json`);
  /** Plants raw bytes the way a damaged record would look: private, but not valid. */
  const plant = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
  };
  const bindingFile = (r: ActivationInput) =>
    path.join(home, "workspaces", ws, "history-bindings", `${r.binding.historyBindingId}.json`);
  const storeDir = (r: ActivationInput) => path.join(home, "workspaces", ws, "history", r.binding.historyBindingId);

  it("activates store, authority, maintenance and binding together and survives a restart", async () => {
    const r = request();
    const first = await open().activation.activate(r);
    expect(first).toMatchObject({
      status: "committed",
      replayed: false,
      result: { historyBindingId: r.binding.historyBindingId, historyStoreId: r.binding.historyStoreId },
    });
    const fresh = open();
    expect(await fresh.providers.validate(keyOf(r))).toEqual({ status: "valid" });
    expect(await fresh.consent.verify(ws, r.binding.consentAuthorityRecordId, r.binding)).toEqual({ valid: true });
    expect(await fresh.bindings.storeOwner(r.binding.historyStoreId)).toMatchObject({ status: "bound" });
    expect(await fresh.activation.status(keyOf(r))).toMatchObject({
      binding: { status: "readable", frozen: false },
      maintenance: "registered",
      maintaining: true,
    });
  });

  it("replays a committed key without a second record", async () => {
    const r = request();
    const a = open().activation;
    await a.activate(r);
    const before = fs.readFileSync(maintenanceFile(r), "utf8");
    const again = await open().activation.activate(r);
    expect(again).toMatchObject({ status: "committed", replayed: true });
    expect(fs.readFileSync(maintenanceFile(r), "utf8")).toBe(before);
  });

  it("applies once under concurrent callers of one key", async () => {
    const r = request();
    const results = await Promise.all(Array.from({ length: 6 }, () => open().activation.activate(r)));
    const fresh = results.filter((x) => x.status === "committed" && !x.replayed);
    expect(fresh).toHaveLength(1);
    for (const x of results) {
      if (x.status === "refused") expect(["IN_PROGRESS", "APPLY_FAILED"]).toContain(x.reason);
    }
    expect(await open().activation.status(keyOf(r))).toMatchObject({ maintaining: true });
  });

  it("lets exactly one of several keys activate the same binding", async () => {
    const base = request();
    const rivals = Array.from({ length: 5 }, (_, i) =>
      request({ historyBindingId: base.binding.historyBindingId, historyStoreId: generateTypedId("historyStore") }, `rival-${String(i)}`));
    const results = await Promise.all(rivals.map((x) => open().activation.activate(x)));
    expect(results.filter((x) => x.status === "committed")).toHaveLength(1);
    const status = await open().activation.status(keyOf(base));
    expect(status.binding.status).toBe("readable");
    const winner = status.binding.status === "readable" ? status.binding.binding.historyStoreId : "";
    expect(rivals.map((x) => x.binding.historyStoreId)).toContain(winner);
  });

  it("leaves no binding when the store step fails, and a retry completes", async () => {
    const r = request();
    fs.mkdirSync(path.join(home, "workspaces", ws, "history"), { recursive: true });
    const elsewhere = path.join(tmp, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, storeDir(r));
    const failed = await open().activation.activate(r);
    expect(failed).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await open().activation.status(keyOf(r))).toMatchObject({ binding: { status: "absent" }, maintaining: false });
    fs.unlinkSync(storeDir(r));
    expect(await open().activation.activate(r)).toMatchObject({ status: "committed", replayed: false });
    expect((await open().activation.status(keyOf(r))).maintaining).toBe(true);
  });

  it("leaves no binding when the authority step fails", async () => {
    const r = request();
    const o = open();
    await o.consent.grant({
      consentAuthorityRecordId: r.binding.consentAuthorityRecordId,
      workspaceId: ws,
      incarnationId: generateTypedId("incarnation"),
      trackingScopeId: generateTypedId("trackingScope"),
    });
    expect(await o.activation.activate(r)).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect(await open().activation.status(keyOf(r))).toMatchObject({ binding: { status: "absent" }, maintenance: "absent" });
  });

  it("leaves no binding when the maintenance record is corrupt (fail closed)", async () => {
    const r = request();
    plant(maintenanceFile(r), "{ not json");
    expect(await open().activation.activate(r)).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    const status = await open().activation.status(keyOf(r));
    expect(status.binding.status).toBe("absent");
    expect(status.maintaining).toBe(false);
  });

  it("leaves no usable binding when the store is already owned by another binding", async () => {
    const first = request();
    await open().activation.activate(first);
    const second = request({ historyStoreId: first.binding.historyStoreId }, "key-2");
    expect(await open().activation.activate(second)).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    const status = await open().activation.status(keyOf(second));
    expect(status.binding.status).toBe("absent");
    expect(status.maintaining).toBe(false);
  });

  it("refuses to activate over a maintenance registration made for another mode", async () => {
    const r = request();
    await open().repos.maintenanceRegistrations.create(keyOf(r), {
      schemaVersion: 1,
      workspaceId: ws,
      historyBindingId: r.binding.historyBindingId,
      mode: "durable-grant",
      registeredAt: clock.toISOString(),
    });
    expect(await open().activation.activate(r)).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    expect((await open().activation.status(keyOf(r))).binding.status).toBe("absent");
  });

  it("fails closed on a quarantined binding instead of treating it as absent", async () => {
    const r = request();
    plant(bindingFile(r), "garbage");
    await expect(open().activation.activate(r)).rejects.toThrow();
    expect((await open().activation.status(keyOf(r))).binding.status).toBe("quarantined");
  });

  it("reports a maintenance record with unknown fields or non-string ids as quarantined", async () => {
    const r = request();
    await open().activation.activate(r);
    const original = fs.readFileSync(maintenanceFile(r), "utf8");
    const parsed = JSON.parse(original) as { data: Record<string, unknown> };
    for (const bad of [{ ...parsed.data, extra: true }, { ...parsed.data, historyBindingId: 7 }, { ...parsed.data, mode: "forever" }]) {
      fs.writeFileSync(maintenanceFile(r), JSON.stringify({ ...JSON.parse(original) as object, data: bad }), { mode: 0o600 });
      const status = await open().activation.status(keyOf(r));
      expect(status.maintenance).toBe("quarantined");
      expect(status.maintaining).toBe(false);
    }
  });

  it("reconciles a prepared record after restart by whether the binding exists", async () => {
    const done = request({}, "done");
    await open().activation.activate(done);
    const pending = request({}, "pending");
    const o = open();
    const prepare = async (r: ActivationInput) => {
      const rel = `journal/${operationIdFor(r.idempotencyKey)}.json`;
      const read = await o.store.read(rel, (v): v is Record<string, unknown> => typeof v === "object");
      const generation = read.status === "ok" ? read.generation : 0;
      const base = read.status === "ok" ? read.data : {};
      await o.store.write(rel, {
        ...base,
        operationId: operationIdFor(r.idempotencyKey),
        idempotencyKey: r.idempotencyKey,
        planId: r.plan.planId,
        planDigest: r.plan.planDigest,
        fence: { resource: activationFenceResource(ws, r.binding.historyBindingId), generation: 0 },
        subject: "subject" in base ? base["subject"] : subjectOf(r),
        state: "prepared",
        attempts: 1,
      }, { expectedGeneration: generation });
    };
    await prepare(done);
    await prepare(pending);
    const report = await open().activation.reconcile();
    expect(report.committed).toEqual([operationIdFor("done")]);
    expect(report.aborted).toEqual([operationIdFor("pending")]);
    expect(await open().activation.activate(pending)).toMatchObject({ status: "committed" });
  });

  it.each([
    ["a different store", (w: ActivationInput) => ({ historyBindingId: w.binding.historyBindingId })],
    ["the same store but a different scope", (w: ActivationInput) => ({
      historyBindingId: w.binding.historyBindingId,
      historyStoreId: w.binding.historyStoreId,
      trackingScopeId: generateTypedId("trackingScope"),
    })],
  ])("reconciles a losing rival key (%s) to aborted, not committed", async (_name, over) => {
    const winner = request({}, "done");
    await open().activation.activate(winner);
    const rival = request(over(winner), "rival");
    const o = open();
    await o.store.write(`journal/${operationIdFor("rival")}.json`, {
      operationId: operationIdFor("rival"),
      idempotencyKey: "rival",
      planId: rival.plan.planId,
      planDigest: rival.plan.planDigest,
      fence: { resource: activationFenceResource(ws, winner.binding.historyBindingId), generation: 0 },
      subject: subjectOf(rival),
      state: "prepared",
      attempts: 1,
    }, { expectedGeneration: 0 });
    const report = await open().activation.reconcile();
    expect(report.committed).toEqual([]);
    expect(report.aborted).toEqual([operationIdFor("rival")]);
    expect((await open().journalRecord("rival"))?.["state"]).toBe("aborted");
  });

  it("quarantines a prepared record that carries no subject to compare", async () => {
    const r = request({}, "nosubject");
    await open().activation.activate(request({ historyBindingId: r.binding.historyBindingId }, "other"));
    const o = open();
    await o.store.write(`journal/${operationIdFor("nosubject")}.json`, {
      operationId: operationIdFor("nosubject"),
      idempotencyKey: "nosubject",
      planId: r.plan.planId,
      planDigest: r.plan.planDigest,
      fence: { resource: activationFenceResource(ws, r.binding.historyBindingId), generation: 0 },
      state: "prepared",
      attempts: 1,
    }, { expectedGeneration: 0 });
    const report = await open().activation.reconcile();
    expect(report.committed).toEqual([]);
    expect(report.quarantined).toEqual([operationIdFor("nosubject")]);
  });

  it("reads the fence generation: a sequential rival after commit fails in apply, not as a stale fence", async () => {
    const winner = request({}, "first");
    await open().activation.activate(winner);
    const rival = request({ historyBindingId: winner.binding.historyBindingId }, "second");
    const result = await open().activation.activate(rival);
    expect(result).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
    const status = await open().activation.status(keyOf(winner));
    expect(status.binding.status === "readable" && status.binding.binding.historyStoreId).toBe(winner.binding.historyStoreId);
  });

  it("quarantines a prepared record whose binding cannot be read", async () => {
    const r = request({}, "unreadable");
    const o = open();
    plant(bindingFile(r), "garbage");
    await o.store.write(`journal/${operationIdFor("unreadable")}.json`, {
      operationId: operationIdFor("unreadable"),
      idempotencyKey: "unreadable",
      planId: r.plan.planId,
      planDigest: r.plan.planDigest,
      fence: { resource: activationFenceResource(ws, r.binding.historyBindingId), generation: 0 },
      state: "prepared",
      attempts: 1,
    }, { expectedGeneration: 0 });
    const report = await open().activation.reconcile();
    expect(report.quarantined).toEqual([operationIdFor("unreadable")]);
  });

  it("refuses a plan for another workspace and an unknown maintenance mode", async () => {
    const r = request();
    const other = request({ workspaceId: generateTypedId("workspace") });
    await expect(open().activation.activate({ ...r, plan: other.plan, binding: { ...r.binding, workspaceId: generateTypedId("workspace") } })).rejects.toThrow();
    await expect(open().activation.activate({ ...r, maintenanceMode: "forever" as never })).rejects.toThrow();
    expect((await open().activation.status(keyOf(r))).binding.status).toBe("absent");
  });

  it("keeps the exit gate: update, pause, frozen query and expiry pause on an activated docs binding", async () => {
    const r = request({ authorityExpiresAt: "2026-06-19T02:00:00.000Z" });
    const o = open();
    await o.activation.activate(r);
    const later = { observedAt: "2026-06-19T00:45:00.000Z", commit: "def456" };
    await o.bindings.update(keyOf(r), { watermark: later, coverage: r.binding.coverage });
    await o.bindings.pause(keyOf(r));
    expect(await o.bindings.query(keyOf(r))).toMatchObject({ status: "readable", frozen: true, binding: { watermark: later } });
    expect((await o.activation.status(keyOf(r))).maintaining).toBe(false);
    await o.bindings.resume(keyOf(r));
    expect((await o.activation.status(keyOf(r))).maintaining).toBe(true);
    clock = new Date("2026-06-19T02:00:01.000Z");
    const expired = await o.activation.status(keyOf(r));
    expect(expired).toMatchObject({ binding: { status: "readable", frozen: true, binding: { pauseReason: "authority-expired" } }, maintaining: false });
  });

  it("stops maintaining when the consent authority is revoked", async () => {
    const r = request();
    const o = open();
    await o.activation.activate(r);
    await o.consent.revoke({ workspaceId: ws, consentAuthorityRecordId: r.binding.consentAuthorityRecordId });
    const status = await open().activation.status(keyOf(r));
    expect(status).toMatchObject({ maintenance: "registered", maintaining: false });
  });
});
