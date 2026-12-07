import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOperationPlan, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createActivationService, type ActivationInput } from "../../../src/mcp/activation.js";
import {
  createExclusionExecutors,
  createExclusionLifecycle,
  type ExclusionLifecycle,
  type ExclusionLifecycleHooks,
} from "../../../src/mcp/exclusion-lifecycle.js";
import { createHistoryBindingService } from "../../../src/mcp/history-binding.js";
import { createOperationCommitEngine } from "../../../src/mcp/operation-commit.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";

describe("include and exclude plans", () => {
  let tmp: string;
  let home: string;
  let clock: Date;
  const ws = generateTypedId("workspace");
  const otherWs = generateTypedId("workspace");
  const inc = generateTypedId("incarnation");

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g82-")));
    home = path.join(tmp, "home");
    clock = new Date("2026-06-19T00:30:00.000Z");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const repos = () => createRecordRepositories(createRecordStore({ root: home }));
  const lifecycle = (
    extra: {
      hooks?: ExclusionLifecycleHooks;
      journalStore?: RecordStore;
      authorize?: (workspaceId: string, phase: string) => boolean | Promise<boolean>;
    } = {},
  ): ExclusionLifecycle => createExclusionLifecycle({ root: home, now: () => clock, ...extra });

  const trackPlan = (workspaceId = ws): OperationPlan => {
    const r = buildOperationPlan({
      operation: "track", workspaceId, incarnationId: inc,
      createdAt: "2026-06-19T00:00:00.000Z", expiresAt: "2026-06-19T01:00:00.000Z",
      preconditions: {},
      effects: { targets: ["docs/"], writeTargets: ["docs/"], targetRepoMutation: false, retainedArtifacts: [] },
      residualRecords: [], approval: {},
    });
    if (!r.ok) throw new Error(r.reason);
    return r.plan;
  };

  const activation = (workspaceId = ws): ActivationInput => ({
    idempotencyKey: `act-${generateTypedId("historyBinding")}`,
    plan: trackPlan(workspaceId),
    maintenanceMode: "session-bound",
    binding: {
      historyBindingId: generateTypedId("historyBinding"),
      historyStoreId: generateTypedId("historyStore"),
      workspaceId,
      incarnationId: inc,
      trackingScopeId: generateTypedId("trackingScope"),
      scope: { root: "docs/", include: ["**/*.md"], exclude: [] },
      storage: "graft-managed",
      provider: { kind: "echo-native", adapter: "echo" },
      watermark: { observedAt: clock.toISOString(), commit: "abc123" },
      coverage: { basis: "git-history", continuity: "continuous" },
      trackingAuthorizationRef: "ta_456",
      consentAuthorityRecordId: generateTypedId("consentAuthority"),
    },
  });
  const activate = async (workspaceId = ws): Promise<string> => {
    const a = activation(workspaceId);
    const done = await createActivationService({ root: home, now: () => clock }).activate(a);
    expect(done.status).toBe("committed");
    return a.binding.historyBindingId;
  };
  const bindingFile = (id: string, workspaceId = ws): string =>
    path.join(home, "workspaces", workspaceId, "history-bindings", `${id}.json`);
  const readBinding = (id: string): Record<string, unknown> =>
    (JSON.parse(fs.readFileSync(bindingFile(id), "utf8")) as { data: Record<string, unknown> }).data;
  const registryFile = (): string => path.join(home, "exclusions", "workspaces.json");
  const excluded = async (): Promise<readonly string[]> => {
    const r = await repos().exclusions.get();
    return r.status === "ok" ? r.data.excludedWorkspaceIds : [];
  };
  const bindingGeneration = async (id: string): Promise<number> => {
    const r = await repos().historyBindings.get({ workspaceId: ws, historyBindingId: id });
    if (r.status !== "ok") throw new Error("binding missing");
    return r.generation;
  };
  const plannedExclude = async (l: ExclusionLifecycle): Promise<OperationPlan> => {
    const out = await l.planExclude({ workspaceId: ws, incarnationId: inc });
    if (out.status !== "planned") throw new Error(`refused ${out.reason}`);
    return out.plan;
  };
  const plannedInclude = async (l: ExclusionLifecycle): Promise<OperationPlan> => {
    const out = await l.planInclude({ workspaceId: ws, incarnationId: inc });
    if (out.status !== "planned") throw new Error(`refused ${out.reason}`);
    return out.plan;
  };
  const snapshot = (): string => {
    const out: string[] = [];
    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir).sort()) {
        const abs = path.join(dir, name);
        if (fs.statSync(abs).isDirectory()) walk(abs);
        else out.push(`${path.relative(home, abs)}:${fs.readFileSync(abs, "utf8")}`);
      }
    };
    walk(home);
    return out.join("\n");
  };

  describe("exclude", () => {
    it("plans without mutating anything and names the active bindings it will pause", async () => {
      const a = await activate();
      const before = snapshot();
      const out = await lifecycle().planExclude({ workspaceId: ws, incarnationId: inc });
      expect(snapshot()).toBe(before);
      expect(out.status).toBe("planned");
      if (out.status !== "planned") return;
      expect(Object.keys(out).sort()).toEqual(["plan", "status"]);
      expect(out.plan.operation).toBe("exclude");
      expect(out.plan.workspaceId).toBe(ws);
      expect(out.plan.effects.targets).toEqual([`binding/${a}`, `exclusion/${ws}`].sort());
      expect(out.plan.effects.retainedArtifacts).toEqual([`binding/${a}`]);
      expect(out.plan.effects.targetRepoMutation).toBe(false);
    });

    it("excludes, pauses active bindings and preserves every record", async () => {
      const a = await activate();
      const b = await activate();
      const maintenance = path.join(home, "workspaces", ws, "maintenance", `${a}.json`);
      const maintenanceBefore = fs.readFileSync(maintenance, "utf8");
      const bBefore = readBinding(b);
      const l = lifecycle();
      const out = await l.commit({ plan: await plannedExclude(l), idempotencyKey: "k" });
      expect(out).toEqual({ status: "committed", replayed: false, operation: "exclude", excluded: true, paused: [a, b].sort(), failed: [] });
      expect(await excluded()).toEqual([ws]);
      for (const id of [a, b]) {
        expect(readBinding(id)).toMatchObject({ lifecycle: "paused", pauseReason: "operator", availability: "readable" });
      }
      // Only the lifecycle fields moved: the rest of the record is preserved.
      const { lifecycle: _l, pauseReason: _p, ...rest } = readBinding(b);
      const { lifecycle: _l2, ...bRest } = bBefore;
      expect(rest).toEqual(bRest);
      expect(fs.readFileSync(maintenance, "utf8")).toBe(maintenanceBefore);
    });

    it("leaves an already paused binding untouched", async () => {
      const a = await activate();
      const l0 = lifecycle();
      await l0.commit({ plan: await plannedExclude(l0), idempotencyKey: "first" });
      await l0.commit({ plan: await plannedInclude(l0), idempotencyKey: "inc" });
      const generation = await bindingGeneration(a);
      const l = lifecycle();
      const plan = await plannedExclude(l);
      expect(plan.effects.targets).toEqual([`exclusion/${ws}`]);
      await l.commit({ plan, idempotencyKey: "second" });
      expect(await bindingGeneration(a)).toBe(generation);
    });

    it("refuses to plan an exclusion that already stands", async () => {
      const l = lifecycle();
      await l.commit({ plan: await plannedExclude(l), idempotencyKey: "k" });
      expect(await l.planExclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "ALREADY_EXCLUDED" });
    });

    it("does not touch another workspace's bindings or exclusion", async () => {
      const mine = await activate();
      const theirs = await activate(otherWs);
      const l = lifecycle();
      await l.commit({ plan: await plannedExclude(l), idempotencyKey: "k" });
      expect(readBinding(mine)["lifecycle"]).toBe("paused");
      expect((JSON.parse(fs.readFileSync(bindingFile(theirs, otherWs), "utf8")) as { data: unknown }).data).toMatchObject({ lifecycle: "active" });
      expect(await excluded()).toEqual([ws]);
    });
  });

  describe("include", () => {
    it("removes the exclusion and never resumes a paused binding", async () => {
      const a = await activate();
      const l = lifecycle();
      await l.commit({ plan: await plannedExclude(l), idempotencyKey: "ex" });
      const generation = await bindingGeneration(a);
      const bytes = fs.readFileSync(bindingFile(a), "utf8");
      const plan = await plannedInclude(l);
      expect(plan.operation).toBe("include");
      expect(plan.effects.targets).toEqual([`exclusion/${ws}`]);
      expect(plan.effects.retainedArtifacts).toEqual([`binding/${a}`]);
      const out = await l.commit({ plan, idempotencyKey: "in" });
      expect(out).toEqual({ status: "committed", replayed: false, operation: "include", excluded: false, paused: [], failed: [] });
      expect(await excluded()).toEqual([]);
      expect(await bindingGeneration(a)).toBe(generation);
      expect(fs.readFileSync(bindingFile(a), "utf8")).toBe(bytes);
      expect(readBinding(a)).toMatchObject({ lifecycle: "paused", pauseReason: "operator" });
    });

    it("refuses to plan an include for a workspace that is not excluded", async () => {
      expect(await lifecycle().planInclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "NOT_EXCLUDED" });
    });

    it("plans without mutating anything", async () => {
      await activate();
      const l = lifecycle();
      await l.commit({ plan: await plannedExclude(l), idempotencyKey: "ex" });
      const before = snapshot();
      await l.planInclude({ workspaceId: ws, incarnationId: inc });
      expect(snapshot()).toBe(before);
    });

    it("keeps another workspace excluded", async () => {
      const l = lifecycle();
      await repos().exclusions.exclude(otherWs);
      await l.commit({ plan: await plannedExclude(l), idempotencyKey: "ex" });
      await l.commit({ plan: await plannedInclude(l), idempotencyKey: "in" });
      expect(await excluded()).toEqual([otherWs]);
    });
  });

  describe("inputs", () => {
    const base = { workspaceId: ws, incarnationId: inc };
    const refused = { status: "refused", reason: "MALFORMED_INPUT" };

    it("refuses unknown, inherited, accessor and non-string fields", async () => {
      const l = lifecycle();
      const inherited = Object.create({ workspaceId: ws }) as Record<string, unknown>;
      inherited["incarnationId"] = inc;
      let reads = 0;
      const accessor = Object.defineProperty({ incarnationId: inc }, "workspaceId", {
        enumerable: true, get() { reads += 1; return ws; },
      });
      for (const bad of [
        { ...base, extra: 1 },
        inherited,
        accessor,
        { ...base, workspaceId: 7 },
        { ...base, incarnationId: undefined },
        { workspaceId: ws },
        null,
        "x",
        { ...base, workspaceId: "not-an-id" },
      ]) {
        expect(await l.planExclude(bad as never)).toEqual(refused);
        expect(await l.planInclude(bad as never)).toEqual(refused);
      }
      expect(reads).toBe(0);
      expect(await excluded()).toEqual([]);
    });

    it("keeps an own __proto__ key so it reaches validation", async () => {
      const hostile = JSON.parse(`{"__proto__":{"workspaceId":"${ws}"},"workspaceId":"${ws}","incarnationId":"${inc}"}`) as unknown;
      expect(await lifecycle().planExclude(hostile as never)).toEqual(refused);
    });
  });

  describe("commit refusals", () => {
    it("refuses a plan that is stale because a binding changed", async () => {
      const a = await activate();
      const l = lifecycle();
      const plan = await plannedExclude(l);
      await createHistoryBindingService(repos(), () => clock).pause({ workspaceId: ws, historyBindingId: a });
      const out = await l.commit({ plan, idempotencyKey: "k" });
      expect(out).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      expect(await excluded()).toEqual([]);
    });

    it("refuses a plan that is stale because a new binding appeared", async () => {
      await activate();
      const l = lifecycle();
      const plan = await plannedExclude(l);
      await activate();
      expect(await l.commit({ plan, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      expect(await excluded()).toEqual([]);
    });

    it("refuses a plan made stale by an unrelated exclusion", async () => {
      const l = lifecycle();
      const plan = await plannedExclude(l);
      await repos().exclusions.exclude(otherWs);
      // The registry is the fence, so any registry change stales a plan reviewed before it.
      expect(await l.commit({ plan, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "FENCE_STALE" });
      expect(await excluded()).toEqual([otherWs]);
    });

    it("refuses an expired plan and changes nothing", async () => {
      const a = await activate();
      const l = lifecycle();
      const plan = await plannedExclude(l);
      clock = new Date(clock.getTime() + 60 * 60 * 1000);
      const out = await l.commit({ plan, idempotencyKey: "k" });
      expect(out).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      expect(await excluded()).toEqual([]);
      expect(readBinding(a)["lifecycle"]).toBe("active");
    });

    it("refuses a plan of another kind, a plan with an extra field and a missing key", async () => {
      const l = lifecycle();
      expect(await l.commit({ plan: trackPlan(), idempotencyKey: "k" })).toEqual({ status: "refused", reason: "PLAN_NOT_EXCLUSION" });
      const plan = await plannedExclude(l);
      expect(await l.commit({ plan: { ...plan, extra: 1 } as never, idempotencyKey: "k" }))
        .toEqual({ status: "refused", reason: "PLAN_NOT_EXCLUSION" });
      await expect(l.commit({ plan, idempotencyKey: "" })).rejects.toThrow();
      expect(await excluded()).toEqual([]);
    });

    it("refuses an exclude plan whose targets were widened beyond what was reviewed", async () => {
      const a = await activate();
      const l = lifecycle();
      const plan = await plannedExclude(l);
      const wider = [...plan.effects.targets, `binding/${generateTypedId("historyBinding")}`];
      const widened = buildOperationPlan({ ...plan, effects: { ...plan.effects, targets: wider, writeTargets: wider } });
      expect(widened.ok).toBe(true);
      if (!widened.ok) return;
      expect(await l.commit({ plan: widened.plan, idempotencyKey: "k" })).toEqual({ status: "refused", reason: "PLAN_NOT_EXCLUSION" });
      expect(readBinding(a)["lifecycle"]).toBe("active");
      expect(await excluded()).toEqual([]);
    });

    it("replays a committed key without applying again", async () => {
      await activate();
      const l = lifecycle();
      const plan = await plannedExclude(l);
      await l.commit({ plan, idempotencyKey: "k" });
      const snap = snapshot();
      const again = await lifecycle().commit({ plan, idempotencyKey: "k" });
      expect(again).toMatchObject({ status: "committed", replayed: true, excluded: true });
      expect(snapshot()).toBe(snap);
    });

    it("returns fresh results that callers cannot use to alter a replay", async () => {
      await activate();
      const l = lifecycle();
      const plan = await plannedExclude(l);
      const first = await l.commit({ plan, idempotencyKey: "k" });
      if (first.status !== "committed") throw new Error("expected commit");
      (first.paused as string[]).push("forged");
      const again = await l.commit({ plan, idempotencyKey: "k" });
      if (again.status !== "committed") throw new Error("expected replay");
      expect(again.paused).not.toContain("forged");
    });

    it("applies once when two commits of one plan race", async () => {
      const a = await activate();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered: () => void = () => undefined;
      const parked = new Promise<void>((resolve) => { entered = resolve; });
      let first = true;
      const hooks: ExclusionLifecycleHooks = {
        beforeRegistryWrite: async () => {
          if (!first) return;
          first = false;
          entered();
          await gate;
        },
      };
      const slow = lifecycle({ hooks });
      const plan = await plannedExclude(slow);
      const loser = slow.commit({ plan, idempotencyKey: "slow" });
      await parked;
      const winner = await lifecycle().commit({ plan, idempotencyKey: "fast" });
      expect(winner).toMatchObject({ status: "committed", replayed: false });
      release();
      expect(await loser).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      expect(await excluded()).toEqual([ws]);
      expect(readBinding(a)["lifecycle"]).toBe("paused");
    });
  });

  describe("fail closed", () => {
    it("refuses to plan on a corrupt registry and leaves it in place", async () => {
      fs.mkdirSync(path.dirname(registryFile()), { recursive: true });
      fs.writeFileSync(registryFile(), "{ not json", { mode: 0o600 });
      const before = snapshot();
      expect(await lifecycle().planExclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "EXCLUSION_UNREADABLE" });
      expect(await lifecycle().planInclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "EXCLUSION_UNREADABLE" });
      expect(snapshot()).toBe(before);
      expect(fs.readdirSync(path.dirname(registryFile()))).toEqual(["workspaces.json"]);
    });

    it("refuses to plan with a corrupt binding and leaves it in place", async () => {
      const a = await activate();
      fs.writeFileSync(bindingFile(a), JSON.stringify({ lifecycle: "active" }));
      const before = snapshot();
      expect(await lifecycle().planExclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "BINDING_UNREADABLE" });
      expect(snapshot()).toBe(before);
    });

    it("refuses a binding record stored under another binding's key", async () => {
      const a = await activate();
      const b = await activate();
      fs.copyFileSync(bindingFile(a), bindingFile(b));
      expect(await lifecycle().planExclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "BINDING_UNREADABLE" });
    });

    it("refuses to plan when a quarantined binding sibling exists", async () => {
      const a = await activate();
      await repos().quarantineHistoryBinding({ workspaceId: ws, historyBindingId: a }, "test");
      expect(await lifecycle().planExclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "BINDING_UNREADABLE" });
    });

    it("refuses to commit when the registry became corrupt", async () => {
      const l = lifecycle();
      const plan = await plannedExclude(l);
      fs.mkdirSync(path.dirname(registryFile()), { recursive: true });
      fs.writeFileSync(registryFile(), "[]", { mode: 0o600 });
      const out = await l.commit({ plan, idempotencyKey: "k" });
      expect(out).toMatchObject({ status: "refused" });
      expect(fs.readFileSync(registryFile(), "utf8")).toBe("[]");
    });
  });

  describe("authorization", () => {
    it("refuses planning and committing without authority, before reading the store", async () => {
      const calls: string[] = [];
      const l = lifecycle({ authorize: (w, phase) => { calls.push(`${phase}:${w}`); return false; } });
      expect(await l.planExclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
      expect(await l.planInclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
      const plan = await plannedExclude(lifecycle());
      expect(await l.commit({ plan, idempotencyKey: "k" })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
      expect(calls[0]).toBe(`plan:${ws}`);
      expect(await excluded()).toEqual([]);
    });

    it("does not reveal that a workspace is already excluded to a caller whose authority lapsed", async () => {
      await repos().exclusions.exclude(ws);
      let n = 0;
      const l = lifecycle({ authorize: () => { n += 1; return n === 1; } });
      expect(await l.planExclude({ workspaceId: ws, incarnationId: inc })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
    });

    it("does not reveal what changed when authority lapses during a stale commit", async () => {
      await activate();
      const plan = await plannedExclude(lifecycle());
      await activate();
      let n = 0;
      const l = lifecycle({ authorize: () => { n += 1; return n === 1; } });
      expect(await l.commit({ plan, idempotencyKey: "k" })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
    });

    it("still reports staleness to a caller who keeps their authority", async () => {
      await activate();
      const plan = await plannedExclude(lifecycle());
      await activate();
      const l = lifecycle({ authorize: () => true });
      const out = await l.commit({ plan, idempotencyKey: "k" });
      expect(out).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
    });
  });

  describe("restart", () => {
    const crashingStore = (failFromWrite: number): RecordStore => {
      const base = createRecordStore({ root: home });
      let n = 0;
      return {
        ...base,
        read: base.read.bind(base),
        write: (rel, data, opts) => {
          n += 1;
          if (n >= failFromWrite) return Promise.reject(new Error("simulated crash"));
          return base.write(rel, data, opts);
        },
      };
    };

    it("finishes the pauses of an exclude that crashed after the registry write", async () => {
      const a = await activate();
      const crashing = lifecycle({
        journalStore: crashingStore(2),
        hooks: { afterRegistryWrite: () => { throw new Error("simulated crash"); } },
      });
      const plan = await plannedExclude(crashing);
      await expect(crashing.commit({ plan, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      expect(await excluded()).toEqual([ws]);
      expect(readBinding(a)["lifecycle"]).toBe("active");

      const restarted = lifecycle();
      const report = await restarted.reconcile();
      expect(report.committed).toHaveLength(1);
      expect(report.quarantined).toEqual([]);
      expect(readBinding(a)).toMatchObject({ lifecycle: "paused", pauseReason: "operator" });
      expect(await restarted.commit({ plan, idempotencyKey: "k" }))
        .toMatchObject({ status: "committed", replayed: true, excluded: true, paused: [a] });
    });

    it("aborts a crash before the registry write and lets the same plan commit afterwards", async () => {
      const a = await activate();
      const crashing = lifecycle({
        journalStore: crashingStore(2),
        hooks: { beforeRegistryWrite: () => { throw new Error("simulated crash"); } },
      });
      const plan = await plannedExclude(crashing);
      await expect(crashing.commit({ plan, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      const restarted = lifecycle();
      const report = await restarted.reconcile();
      expect(report.aborted).toHaveLength(1);
      expect(await excluded()).toEqual([]);
      expect(await restarted.commit({ plan, idempotencyKey: "k" })).toMatchObject({ status: "committed", replayed: false });
      expect(readBinding(a)["lifecycle"]).toBe("paused");
    });

    it("reconciles an include that crashed after the registry write as applied", async () => {
      const a = await activate();
      const l = lifecycle();
      await l.commit({ plan: await plannedExclude(l), idempotencyKey: "ex" });
      const crashing = lifecycle({
        journalStore: crashingStore(2),
        hooks: { afterRegistryWrite: () => { throw new Error("simulated crash"); } },
      });
      const plan = await plannedInclude(crashing);
      await expect(crashing.commit({ plan, idempotencyKey: "in" })).rejects.toThrow("simulated crash");
      const report = await lifecycle().reconcile();
      expect(report.committed).toHaveLength(1);
      expect(await excluded()).toEqual([]);
      expect(readBinding(a)["lifecycle"]).toBe("paused");
    });

    it("quarantines a crashed operation whose outcome cannot be proven", async () => {
      await activate();
      const crashing = lifecycle({
        journalStore: crashingStore(2),
        hooks: { afterRegistryWrite: () => { throw new Error("simulated crash"); } },
      });
      const plan = await plannedExclude(crashing);
      await expect(crashing.commit({ plan, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      // Two more registry changes land before restart: our write can no longer be told from theirs.
      await repos().exclusions.include(ws);
      await repos().exclusions.exclude(otherWs);
      const report = await lifecycle().reconcile();
      expect(report.quarantined).toHaveLength(1);
      expect(report.committed).toEqual([]);
    });
  });

  describe("commit engine", () => {
    it("commits an exclude and an include through the engine and its specialized commands", async () => {
      const a = await activate();
      const store = createRecordStore({ root: home });
      const l = lifecycle();
      const executors = createExclusionExecutors(l);
      let approvals = 0;
      const engine = createOperationCommitEngine({
        store,
        now: () => clock,
        approvals: { approve: () => { approvals += 1; return Promise.resolve({ ok: true, approvalId: "a".repeat(31) + String(approvals) }); } },
        executors,
      });
      const exclude = await plannedExclude(l);
      expect((await engine.submitPlan(exclude)).ok).toBe(true);
      expect(await engine.commitSpecialized("workspace_include", { planId: exclude.planId, approvalToken: "t" }))
        .toMatchObject({ status: "refused", reason: "ALIAS_OPERATION_MISMATCH" });
      const done = await engine.commitSpecialized("workspace_exclude", { planId: exclude.planId, approvalToken: "t" });
      expect(done).toMatchObject({ status: "committed", replayed: false, result: { operation: "exclude", excluded: true, paused: [a] } });

      const include = await plannedInclude(l);
      await engine.submitPlan(include);
      expect(await engine.commitSpecialized("workspace_include", { planId: include.planId, approvalToken: "t2" }))
        .toMatchObject({ status: "committed", result: { operation: "include", excluded: false } });
      expect(await excluded()).toEqual([]);
      expect(readBinding(a)["lifecycle"]).toBe("paused");
    });

    it("refuses through an executor a plan of the other kind", async () => {
      const l = lifecycle();
      const executors = createExclusionExecutors(l);
      const include = await (async () => { await repos().exclusions.exclude(ws); return plannedInclude(l); })();
      const out = await executors.exclude.commit({ plan: include, idempotencyKey: "k" });
      expect(out).toMatchObject({ status: "refused" });
      expect(await excluded()).toEqual([ws]);
    });
  });
});
