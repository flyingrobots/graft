import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildArtifactEnvelope, type ExpectedArtifactContext } from "../../../src/cache/artifact-envelope.js";
import { createIncarnationCache, type CacheKind } from "../../../src/cache/incarnation-cache.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { WorkspaceViewRegistry, type VisibilityContext } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createApprovalAdapter, issueApprovalToken } from "../../../src/mcp/approval-adapter.js";
import { createCachePruner } from "../../../src/cache/cache-prune.js";
import { createActivationService } from "../../../src/mcp/activation.js";
import { createExclusionLifecycle } from "../../../src/mcp/exclusion-lifecycle.js";
import { createExclusionPolicy } from "../../../src/mcp/exclusion-policy.js";
import { createHistoryBindingService, isHistoryBinding, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createOperationCommitEngine, plainCopy } from "../../../src/mcp/operation-commit.js";
import { createRecordRepositories, exclusionPostureLockPath } from "../../../src/mcp/record-repositories.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";
import { createWorkspaceForgetter, type ForgetHooks, type WorkspaceForgetter } from "../../../src/mcp/workspace-forget.js";
import { inspectRegistryRecord, removeRegistryRecordIf } from "../../../src/mcp/workspace-registry.js";
import type { OperationPlan } from "../../../src/contracts/operation-plan.js";

const WS = generateTypedId("workspace");
const WS_OTHER = generateTypedId("workspace");
const INC = generateTypedId("incarnation");
const INC_B = generateTypedId("incarnation");
const INC_OTHER = generateTypedId("incarnation");
const HB = generateTypedId("historyBinding");
const HS = generateTypedId("historyStore");
const CA = generateTypedId("consentAuthority");
const HB_OTHER = generateTypedId("historyBinding");
const HS_OTHER = generateTypedId("historyStore");
const SCOPE = generateTypedId("trackingScope");
const PROVIDER = { kind: "echo-native", adapter: "echo" } as const;
const T0 = new Date("2026-12-06T00:00:00.000Z");
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;
const SELECT_ALL = { registry: true, cache: true, history: true };

function visibility(ws: string): { viewId: string; context: VisibilityContext } {
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const viewId = views.define(ws, { root: "", include: ["**/*"], exclude: [] });
  const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
  capabilities.attach(g.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [viewId] }, actions: ["status"] });
  const r = views.open(g.credential, viewId);
  if (!r.ok) throw new Error("open failed");
  return { viewId, context: r.visibilityContext };
}

/** A complete binding record the history service accepts; a paused one carries its reason. */
function bindingRecord(ws: string, hb: string, hs: string, lifecycle: "active" | "paused"): Record<string, unknown> {
  const record = {
    schemaVersion: 1, workspaceId: ws, historyBindingId: hb, historyStoreId: hs, incarnationId: INC, trackingScopeId: SCOPE,
    scope: { root: "docs", include: ["**/*.md"], exclude: [] }, storage: "graft-managed", provider: PROVIDER,
    watermark: { observedAt: T0.toISOString() }, coverage: { basis: "git-history", continuity: "continuous" },
    trackingAuthorizationRef: "ta_456", consentAuthorityRecordId: CA, lifecycle, availability: "readable",
    ...(lifecycle === "paused" ? { pauseReason: "operator" } : {}),
  };
  if (!isHistoryBinding(record)) throw new Error("seed is not a valid binding");
  return record;
}

/** Every file under the home as `relative path` to its bytes, for exact before/after comparison. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

describe("workspace forget plans", () => {
  let tmp: string;
  let home: string;
  let store: RecordStore;
  let repos: ReturnType<typeof createRecordRepositories>;
  let seq = 0;
  let allow = true;

  const rel = (...parts: string[]): string => path.join(home, ...parts);
  const exists = (...parts: string[]): boolean => fs.existsSync(rel(...parts));

  async function seedArtifact(ws: string, inc: string, kind: CacheKind = "outlines"): Promise<string> {
    seq += 1;
    const v = visibility(ws);
    const ctx: ExpectedArtifactContext = { workspaceId: ws, incarnationId: inc, workspaceViewId: v.viewId, visibilityContext: v.context, transform: TRANSFORM };
    const env = buildArtifactEnvelope({
      workspaceId: ws, incarnationId: inc, workspaceViewId: v.viewId, visibilityContext: v.context,
      inputs: [{ workspaceRelativePath: `docs/f${String(seq)}.md`, snapshot: SNAPSHOT }], transform: TRANSFORM,
    });
    expect(await createIncarnationCache({ root: home }).put(ctx, kind, env, { n: seq })).toEqual({ status: "created" });
    return env.artifactId;
  }
  const artifactFile = (ws: string, inc: string, kind: CacheKind, id: string): string[] =>
    ["workspaces", ws, "incarnations", inc, "cache", kind, `${id}.json`];

  async function seedWorkspace(ws: string, incs: string[], hb: string, hs: string): Promise<{
    artifacts: string[]; viewId: string; observationId: string;
  }> {
    const records = createIncarnationRecords({ root: home });
    for (const inc of incs) {
      await records.create({
        schemaVersion: 1, workspaceId: ws, incarnationId: inc, incarnationStatus: "confirmed",
        evidence: { canonicalRoot: "/work/graft" }, createdAt: T0.toISOString(), updatedAt: T0.toISOString(),
      });
    }
    // The registry writes workspace metadata as plain JSON, not a record-store envelope.
    fs.writeFileSync(rel("workspaces", ws, "metadata.json"), `${JSON.stringify({
      schemaVersion: 1, workspaceId: ws, displayName: "graft", canonicalRoot: "/work/graft", gitCommonDir: "/work/graft/.git",
      sanitizedRemotes: [], incarnationId: incs[0], historyBindingIds: [], storage: { registry: "graft-managed", cache: "graft-managed" },
      createdAt: T0.toISOString(), lastObservedAt: T0.toISOString(),
      retention: { cachePolicy: "derived-content", workspaceBudgetBytes: 1024, ttlDays: 30 },
    }, null, 2)}\n`, { mode: 0o600 });
    const artifacts = [await seedArtifact(ws, incs[0]!, "outlines"), await seedArtifact(ws, incs[0]!, "maps")];
    if (incs[1] !== undefined) artifacts.push(await seedArtifact(ws, incs[1], "documents"));
    const viewId = generateTypedId("view");
    await repos.views.create({ workspaceId: ws, viewId }, { workspaceId: ws, viewId });
    const observationId = `obs_${String(++seq)}abc`;
    await repos.observations.create({ workspaceId: ws, observationId }, { workspaceId: ws, observationId });
    await repos.historyBindings.create({ workspaceId: ws, historyBindingId: hb }, bindingRecord(ws, hb, hs, "paused"));
    await repos.maintenanceRegistrations.create({ workspaceId: ws, historyBindingId: hb }, {
      schemaVersion: 1, workspaceId: ws, historyBindingId: hb, mode: "durable-grant", registeredAt: T0.toISOString(),
    });
    await store.write(`workspaces/${ws}/history/${hb}/store.json`, {
      schemaVersion: 1, workspaceId: ws, historyBindingId: hb, historyStoreId: hs, provider: PROVIDER, state: "initialized",
    }, { expectedGeneration: 0 });
    await repos.historyStoreClaims.create({ historyStoreId: hs }, { historyStoreId: hs, historyBindingId: hb, workspaceId: ws, state: "claimed" });
    const ca = ws === WS ? CA : generateTypedId("consentAuthority");
    await repos.consentAuthorities.create({ workspaceId: ws, consentAuthorityRecordId: ca }, {
      schemaVersion: 1, workspaceId: ws, consentAuthorityRecordId: ca, incarnationId: incs[0], trackingScopeId: SCOPE,
      grantedAt: T0.toISOString(), state: "granted",
    });
    await repos.receipts.create({ receiptId: `rcpt_${ws.slice(3, 12)}` }, {
      receiptId: `rcpt_${ws.slice(3, 12)}`, workspaceId: ws, consentAuthorityRecordId: ca, recordedAt: T0.toISOString(), retentionDays: 90, containsAbsolutePaths: false,
    });
    return { artifacts, viewId, observationId };
  }

  function forgetter(extra: { journalStore?: RecordStore; store?: RecordStore; hooks?: ForgetHooks; now?: () => Date; authorize?: (ws: string) => boolean } = {}): WorkspaceForgetter {
    return createWorkspaceForgetter({
      root: home, now: extra.now ?? (() => T0), authorize: extra.authorize ?? (() => allow),
      ...(extra.journalStore === undefined ? {} : { journalStore: extra.journalStore }),
      ...(extra.store === undefined ? {} : { store: extra.store }),
      ...(extra.hooks === undefined ? {} : { hooks: extra.hooks }),
    });
  }

  const request = (select = SELECT_ALL): unknown => ({ workspaceId: WS, incarnationId: INC, select });

  async function plan(f: WorkspaceForgetter, select = SELECT_ALL): Promise<OperationPlan> {
    const r = await f.plan(request(select));
    if (r.status !== "planned") throw new Error(`plan not made: ${r.status} ${JSON.stringify(r)}`);
    return r.plan;
  }

  function crashingStore(failFromWrite: number): RecordStore {
    const base = createRecordStore({ root: home });
    let n = 0;
    return {
      ...base,
      read: base.read.bind(base),
      write: (r, data, opts) => {
        n += 1;
        if (n >= failFromWrite) return Promise.reject(new Error("simulated crash"));
        return base.write(r, data, opts);
      },
    };
  }

  /** Changes the workspace metadata bytes while keeping it a valid registry record. */
  function renameWorkspace(): Record<string, unknown> {
    const file = rel("workspaces", WS, "metadata.json");
    const edited = { ...(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>), displayName: "renamed" };
    fs.writeFileSync(file, JSON.stringify(edited), { mode: 0o600 });
    return edited;
  }

  /** The seeded binding's dependants, as targets and as files, in target order. */
  const dependants = [`history/${HB}/claim/${HS}`, `history/${HB}/maintenance`, `history/${HB}/manifest`, `history/consent/${CA}`].sort();
  const dependantFiles = (): boolean[] => [
    exists("history-stores", `${HS}.json`), exists("workspaces", WS, "maintenance", `${HB}.json`),
    exists("workspaces", WS, "history", HB, "store.json"), exists("workspaces", WS, "consent-authority", `${CA}.json`),
  ];
  const ALL_KEPT = [true, true, true, true];

  let seeded: Awaited<ReturnType<typeof seedWorkspace>>;

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g83-")));
    home = path.join(tmp, "home");
    store = createRecordStore({ root: home });
    repos = createRecordRepositories(store);
    allow = true;
    seeded = await seedWorkspace(WS, [INC, INC_B], HB, HS);
    await seedWorkspace(WS_OTHER, [INC_OTHER], HB_OTHER, HS_OTHER);
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("plan", () => {
    it("mutates nothing, names exactly the workspace's records and discloses residue and posture", async () => {
      const before = snapshot(home);
      const r = await forgetter().plan(request());
      expect(snapshot(home)).toEqual(before);
      if (r.status !== "planned") throw new Error("expected a plan");
      expect(Object.keys(r).sort()).toEqual(["exclusion", "plan", "status"]);
      expect(r.exclusion).toBe("allowed");
      const p = r.plan;
      expect(p.operation).toBe("forget");
      expect(p.effects.targets).toEqual([
        ...seeded.artifacts.map((id, i) => [`cache/${i < 2 ? INC : INC_B}/${["outlines", "maps", "documents"][i]!}/${id}`][0]!),
        `history/${HB}/binding`, `history/${HB}/claim/${HS}`, `history/consent/${CA}`, `history/${HB}/maintenance`, `history/${HB}/manifest`,
        `registry/incarnation/${INC}`, `registry/incarnation/${INC_B}`, `registry/observation/${seeded.observationId}`,
        `registry/view/${seeded.viewId}`, "registry/workspace",
      ].sort());
      expect(p.effects.writeTargets).toEqual(p.effects.targets);
      expect(p.effects.targetRepoMutation).toBe(false);
      expect(p.effects.targets.some((t) => t.includes(WS_OTHER) || t.includes(INC_OTHER))).toBe(false);
      expect(p.preconditions["exclusion"]).toBe("allowed");
      const kinds = p.residualRecords.map((x) => x.kind);
      expect(kinds).toEqual(expect.arrayContaining(["consent-audit", "operation-plan", "operation-journal", "commit-claim", "forget-fence"]));
      expect(p.residualRecords.find((x) => x.kind === "consent-audit")).toEqual({ kind: "consent-audit", retentionDays: 90, containsAbsolutePaths: false });
      expect(JSON.stringify(p)).not.toContain("/work/graft");
    });

    it("selects by category and names the unselected records as retained", async () => {
      const p = await plan(forgetter(), { registry: false, cache: true, history: false });
      expect(p.effects.targets).toHaveLength(3);
      expect(p.effects.targets.every((t) => t.startsWith("cache/"))).toBe(true);
      expect(p.effects.retainedArtifacts).toContain("registry/workspace");
      expect(p.effects.retainedArtifacts).toContain(`history/${HB}/binding`);
      expect(await forgetter().plan(request({ registry: false, cache: false, history: false }))).toMatchObject({ status: "refused", reason: "EMPTY_TARGET_SET" });
    });

    it("blocks on a corrupt record and leaves it exactly where it is", async () => {
      const file = rel(...artifactFile(WS, INC, "outlines", seeded.artifacts[0]!));
      fs.writeFileSync(file, "{ not json", { mode: 0o600 });
      const before = snapshot(home);
      const r = await forgetter().plan(request());
      expect(r).toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: [`cache/${INC}/outlines/${seeded.artifacts[0]!}`] });
      expect(snapshot(home)).toEqual(before);
      // An unselected category does not block.
      expect((await forgetter().plan(request({ registry: true, cache: false, history: true }))).status).toBe("planned");
    });

    it("blocks on a record that does not describe its key", async () => {
      await store.write(`workspaces/${WS}/views/${seeded.viewId}.json`, { workspaceId: WS_OTHER, viewId: seeded.viewId }, { expectedGeneration: 1 });
      expect(await forgetter().plan(request())).toMatchObject({ status: "blocked", reason: "STATE_UNREADABLE", targets: [`registry/view/${seeded.viewId}`] });
    });

    it("blocks on registry metadata that names another workspace", async () => {
      fs.writeFileSync(rel("workspaces", WS, "metadata.json"), JSON.stringify({ workspaceId: WS_OTHER }), { mode: 0o600 });
      expect(await forgetter().plan(request())).toMatchObject({ status: "blocked", reason: "STATE_UNREADABLE", targets: ["registry/workspace"] });
    });

    it("blocks on an active binding unless the workspace is excluded", async () => {
      await store.write(`workspaces/${WS}/history-bindings/${HB}.json`, bindingRecord(WS, HB, HS, "active"), { expectedGeneration: 1 });
      expect(await forgetter().plan(request())).toEqual({ status: "blocked", reason: "HISTORY_ACTIVE", targets: [`history/${HB}/binding`] });
      expect((await forgetter().plan(request({ registry: true, cache: true, history: false }))).status).toBe("planned");
      await repos.exclusions.exclude(WS);
      const r = await forgetter().plan(request());
      expect(r).toMatchObject({ status: "planned", exclusion: "excluded" });
    });

    it("blocks while provider data exists", async () => {
      fs.mkdirSync(rel("workspaces", WS, "history", HB, "provider"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(rel("workspaces", WS, "history", HB, "provider", "objects"), "x", { mode: 0o600 });
      expect(await forgetter().plan(request())).toEqual({ status: "blocked", reason: "PROVIDER_DATA_PRESENT", targets: [`history/${HB}/manifest`] });
    });

    it("refuses when the exclusion registry is unreadable and does not move it", async () => {
      await repos.exclusions.exclude(WS_OTHER);
      fs.writeFileSync(rel("exclusions", "workspaces.json"), "garbage", { mode: 0o600 });
      expect(await forgetter().plan(request())).toEqual({ status: "refused", reason: "EXCLUSION_UNREADABLE" });
      expect(fs.readFileSync(rel("exclusions", "workspaces.json"), "utf8")).toBe("garbage");
    });

    it("discloses unreadable receipts as residue with absolute paths assumed", async () => {
      fs.writeFileSync(rel("consent", "rcpt_broken.json"), "nope", { mode: 0o600 });
      const p = await plan(forgetter());
      expect(p.residualRecords).toContainEqual({ kind: "consent-audit-unreadable", retentionDays: 0, containsAbsolutePaths: true });
      expect(exists("consent", "rcpt_broken.json")).toBe(true);
    });
  });

  describe("authorization and request shape", () => {
    it("reveals nothing to an unauthorized caller, including one whose authority lapses mid-plan", async () => {
      allow = false;
      const before = snapshot(home);
      expect(await forgetter().plan(request())).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
      let calls = 0;
      const flips = forgetter({ authorize: () => { calls += 1; return calls === 1; } });
      fs.writeFileSync(rel(...artifactFile(WS, INC, "outlines", seeded.artifacts[0]!)), "x", { mode: 0o600 });
      expect(await flips.plan(request())).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
      expect(calls).toBe(2);
      expect(snapshot(home)).toEqual({ ...before, [path.join(...artifactFile(WS, INC, "outlines", seeded.artifacts[0]!))]: "x" });
    });

    it("rejects unknown, inherited, own __proto__, non-boolean and accessor fields", async () => {
      const f = forgetter();
      const good = { workspaceId: WS, incarnationId: INC, select: { ...SELECT_ALL } };
      const bad: unknown[] = [
        { ...good, extra: 1 },
        { ...good, select: { ...SELECT_ALL, extra: true } },
        { ...good, select: { registry: true, cache: true } },
        { ...good, select: { ...SELECT_ALL, cache: "yes" } },
        { ...good, workspaceId: 7 },
        { ...good, workspaceId: "ws_nope" },
        { ...good, incarnationId: WS },
        Object.assign(Object.create({ workspaceId: WS }) as object, { incarnationId: INC, select: SELECT_ALL }),
        JSON.parse(`{"workspaceId":"${WS}","incarnationId":"${INC}","select":{"registry":true,"cache":true,"history":true},"__proto__":{"x":1}}`),
        JSON.parse(`{"workspaceId":"${WS}","incarnationId":"${INC}","select":{"registry":true,"cache":true,"history":true,"__proto__":true}}`),
        Object.defineProperty({ incarnationId: INC, select: SELECT_ALL }, "workspaceId", { enumerable: true, get: () => WS }),
        [], null, undefined, "x",
      ];
      for (const req of bad) expect(await f.plan(req)).toEqual({ status: "refused", reason: "MALFORMED_REQUEST" });
      expect((await f.plan(good)).status).toBe("planned");
    });

    it("never reads a caller object twice", async () => {
      let reads = 0;
      const select = { registry: true, cache: true, history: true };
      const req = {
        incarnationId: INC, select,
        get workspaceId(): string { reads += 1; return WS; },
      };
      expect(await forgetter().plan(req)).toEqual({ status: "refused", reason: "MALFORMED_REQUEST" });
      expect(reads).toBe(0);
    });
  });

  describe("commit", () => {
    it("deletes exactly the reviewed set and nothing else", async () => {
      const f = forgetter();
      const p = await plan(f);
      const stranger = await seedArtifact(WS, INC, "documents"); // appears after review
      const survivors = snapshot(home);
      const r = await f.commit({ plan: p, idempotencyKey: "k1" });
      if (r.status !== "committed") throw new Error(`commit: ${JSON.stringify(r)}`);
      expect(Object.keys(r).sort()).toEqual(["deleted", "failed", "replayed", "status"]);
      expect([...r.deleted].sort()).toEqual([...p.effects.targets].sort());
      expect(r.failed).toEqual([]);
      // Reviewed set gone.
      for (const id of seeded.artifacts.slice(0, 2)) expect(exists(...artifactFile(WS, INC, id === seeded.artifacts[0] ? "outlines" : "maps", id))).toBe(false);
      expect(exists("workspaces", WS, "metadata.json")).toBe(false);
      expect(exists("workspaces", WS, "incarnations", INC, "metadata.json")).toBe(false);
      expect(exists("workspaces", WS, "history-bindings", `${HB}.json`)).toBe(false);
      expect(exists("history-stores", `${HS}.json`)).toBe(false);
      expect(exists(...artifactFile(WS, INC_B, "documents", seeded.artifacts[2]!))).toBe(false);
      expect(exists("workspaces", WS, "incarnations", INC_B, "metadata.json")).toBe(false);
      expect(exists("workspaces", WS, "views", `${seeded.viewId}.json`)).toBe(false);
      expect(exists("workspaces", WS, "observations", `${seeded.observationId}.json`)).toBe(false);
      expect(exists("workspaces", WS, "maintenance", `${HB}.json`)).toBe(false);
      expect(exists("workspaces", WS, "history", HB, "store.json")).toBe(false);
      expect(exists("workspaces", WS, "consent-authority", `${CA}.json`)).toBe(false);
      // A record that appeared after review, other workspaces, audit receipts and the fence stay.
      expect(exists(...artifactFile(WS, INC, "documents", stranger))).toBe(true);
      expect(exists("consent", `rcpt_${WS.slice(3, 12)}.json`)).toBe(true);
      expect(exists("forget-fences", `${WS}.json`)).toBe(true);
      const after = snapshot(home);
      for (const [file, bytes] of Object.entries(survivors)) {
        if (file.includes(WS_OTHER) || file.includes(HS_OTHER) || file.startsWith("consent") || file.includes(stranger)) expect(after[file]).toBe(bytes);
      }
      expect(Object.keys(after).filter((k) => k.includes(WS_OTHER)).length).toBeGreaterThan(5);
    });

    it("leaves unselected categories untouched", async () => {
      const f = forgetter();
      const p = await plan(f, { registry: false, cache: true, history: false });
      await f.commit({ plan: p, idempotencyKey: "k" });
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
      expect(exists("workspaces", WS, "history-bindings", `${HB}.json`)).toBe(true);
      expect(exists(...artifactFile(WS, INC, "outlines", seeded.artifacts[0]!))).toBe(false);
    });

    it("does not change exclusion policy: an excluded-and-forgotten location stays excluded", async () => {
      await repos.exclusions.exclude(WS);
      const f = forgetter();
      const p = await plan(f);
      expect((await f.commit({ plan: p, idempotencyKey: "k" })).status).toBe("committed");
      expect(await createExclusionPolicy(repos).status({ workspaceId: WS })).toBe("excluded");
      expect(await repos.exclusions.get()).toMatchObject({ status: "ok", data: { excludedWorkspaceIds: [WS] } });
    });

    it("replays a retry without deleting again and survives a restart", async () => {
      const removals: string[] = [];
      const f = forgetter({ hooks: { beforeRemove: (t) => { removals.push(t); } } });
      const p = await plan(f);
      const first = await f.commit({ plan: p, idempotencyKey: "k" });
      const fenceAfterFirst = fs.readFileSync(rel("forget-fences", `${WS}.json`), "utf8");
      const replayRemovals: string[] = [];
      const again = await forgetter({ hooks: { beforeRemove: (t) => { replayRemovals.push(t); } } }).commit({ plan: p, idempotencyKey: "k" });
      expect(replayRemovals).toEqual([]);
      expect(fs.readFileSync(rel("forget-fences", `${WS}.json`), "utf8")).toBe(fenceAfterFirst);
      expect(first).toMatchObject({ status: "committed", replayed: false });
      expect(again).toMatchObject({ status: "committed", replayed: true });
      if (first.status !== "committed" || again.status !== "committed") throw new Error("expected commits");
      expect(again.deleted).toEqual(first.deleted);
      expect(removals).toHaveLength(p.effects.targets.length);
    });

    it("applies once when two commits of one plan race", async () => {
      const removals: string[] = [];
      const f = forgetter({ hooks: { beforeRemove: (t) => { removals.push(t); } } });
      const p = await plan(f);
      const results = await Promise.all([f.commit({ plan: p, idempotencyKey: "k" }), f.commit({ plan: p, idempotencyKey: "k" })]);
      expect(results.filter((r) => r.status === "committed" && !r.replayed)).toHaveLength(1);
      expect(removals).toHaveLength(p.effects.targets.length);
    });

    it("refuses a rival plan once the first has moved the fence", async () => {
      const f = forgetter();
      const a = await plan(f, { registry: false, cache: true, history: false });
      const b = await plan(f, { registry: true, cache: false, history: false });
      expect((await f.commit({ plan: a, idempotencyKey: "a" })).status).toBe("committed");
      const r = await f.commit({ plan: b, idempotencyKey: "b" });
      expect(r).toMatchObject({ status: "refused" });
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });

    const staleCases: [string, () => Promise<void> | void][] = [
      ["a record whose generation moved", async () => {
        await store.write(`workspaces/${WS}/views/${seeded.viewId}.json`, { workspaceId: WS, viewId: seeded.viewId, touched: true }, { expectedGeneration: 1 });
      }],
      ["registry metadata whose bytes changed", () => { renameWorkspace(); }],
      ["a reviewed record that vanished", () => {
        fs.rmSync(rel(...artifactFile(WS, INC, "maps", seeded.artifacts[1]!)));
      }],
      ["an exclusion that landed after review", async () => { await repos.exclusions.exclude(WS); }],
    ];
    for (const [name, mutate] of staleCases) {
      it(`refuses with nothing deleted after ${name}`, async () => {
        const f = forgetter();
        const p = await plan(f);
        await mutate();
        const withoutJournal = (): Record<string, string> =>
          Object.fromEntries(Object.entries(snapshot(home)).filter(([k]) => !k.startsWith("journal")));
        const before = withoutJournal();
        const r = await f.commit({ plan: p, idempotencyKey: "k" });
        expect(r).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
        expect(withoutJournal()).toEqual(before);
        expect(exists("forget-fences", `${WS}.json`)).toBe(false);
      });
    }

    it("refuses an expired plan and a plan that is not a forget plan", async () => {
      const f = forgetter();
      const p = await plan(f);
      const late = forgetter({ now: () => new Date(T0.getTime() + 3_600_000) });
      expect(await late.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      expect(await f.commit({ plan: { ...p, operation: "prune" }, idempotencyKey: "k" })).toEqual({ status: "refused", reason: "PLAN_NOT_FORGET" });
      expect(await f.commit({ plan: { ...p, extra: 1 }, idempotencyKey: "k" })).toEqual({ status: "refused", reason: "PLAN_NOT_FORGET" });
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });

    it("hides the stale change list from a caller whose authority lapsed", async () => {
      let calls = 0;
      const f = forgetter({ authorize: () => { calls += 1; return calls <= 3; } });
      const p = await plan(f); // calls 1 and 2
      await repos.exclusions.exclude(WS);
      expect(await f.commit({ plan: p, idempotencyKey: "k" })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
      allow = false;
      expect(await forgetter().commit({ plan: p, idempotencyKey: "k2" })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
    });

    it("reports a failed removal as partial and spends the plan", async () => {
      let broke = false;
      const f = forgetter({ hooks: { beforeRemove: (t) => { if (t === "registry/workspace" && !broke) { broke = true; throw new Error("disk"); } } } });
      const p = await plan(f);
      const r = await f.commit({ plan: p, idempotencyKey: "k" });
      expect(r).toMatchObject({ status: "partial", failed: ["registry/workspace"] });
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
      const again = await f.commit({ plan: p, idempotencyKey: "k2" });
      expect(again).toMatchObject({ status: "refused", reason: "FENCE_STALE" });
    });

    it("keeps a record that changes between the recheck and its removal", async () => {
      let edited: Record<string, unknown> = {};
      const f = forgetter({
        hooks: {
          beforeRemove: async (t) => {
            if (t === `registry/view/${seeded.viewId}`) {
              await store.write(`workspaces/${WS}/views/${seeded.viewId}.json`, { workspaceId: WS, viewId: seeded.viewId, touched: true }, { expectedGeneration: 1 });
            }
            if (t === "registry/workspace") edited = renameWorkspace();
          },
        },
      });
      const r = await f.commit({ plan: await plan(f), idempotencyKey: "k" });
      expect(r).toMatchObject({ status: "partial" });
      if (r.status !== "partial") throw new Error("expected partial");
      expect([...r.failed].sort()).toEqual(["registry/workspace", `registry/view/${seeded.viewId}`].sort());
      expect(JSON.parse(fs.readFileSync(rel("workspaces", WS, "metadata.json"), "utf8"))).toEqual(edited);
      expect(edited["displayName"]).toBe("renamed");
      expect(exists("workspaces", WS, "views", `${seeded.viewId}.json`)).toBe(true);
    });

    it("deletes a binding before everything it depends on, and the workspace metadata last", async () => {
      const order: string[] = [];
      const f = forgetter({ hooks: { beforeRemove: (t) => { order.push(t); } } });
      await f.commit({ plan: await plan(f), idempotencyKey: "k" });
      expect(order[0]?.startsWith("cache/")).toBe(true);
      expect(order[order.length - 1]).toBe("registry/workspace");
      for (const dependant of dependants) expect(order.indexOf(dependant)).toBeGreaterThan(order.indexOf(`history/${HB}/binding`));
    });
  });

  describe("restart", () => {
    it("rolls a crash after the fence bump forward to exactly the reviewed set", async () => {
      const crash = crashingStore(2);
      const stopAfter = 2;
      let removed = 0;
      const f = forgetter({
        journalStore: crash,
        hooks: { afterRemove: () => { removed += 1; if (removed === stopAfter) throw new Error("simulated crash"); } },
      });
      const p = await plan(f);
      const stranger = await seedArtifact(WS, INC, "documents");
      await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
      const report = await forgetter().reconcile();
      expect(report.committed).toHaveLength(1);
      expect(exists("workspaces", WS, "metadata.json")).toBe(false);
      expect(exists("history-stores", `${HS}.json`)).toBe(false);
      expect(exists(...artifactFile(WS, INC, "documents", stranger))).toBe(true);
      expect(exists("workspaces", WS_OTHER, "metadata.json")).toBe(true);
      const replay = await forgetter().commit({ plan: p, idempotencyKey: "k" });
      expect(replay).toMatchObject({ status: "committed", replayed: true });
    });

    it("aborts a crash before the fence bump and deletes nothing", async () => {
      const f = forgetter({ journalStore: crashingStore(2), hooks: { beforeFenceBump: () => { throw new Error("simulated crash"); } } });
      const p = await plan(f);
      await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      const before = snapshot(home);
      const report = await forgetter().reconcile();
      expect(report.aborted).toHaveLength(1);
      const after = snapshot(home);
      expect(Object.keys(after).filter((k) => !k.startsWith("journal"))).toEqual(Object.keys(before).filter((k) => !k.startsWith("journal")));
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });

    it("quarantines when another operation moved the fence", async () => {
      const f = forgetter({ journalStore: crashingStore(2), hooks: { beforeFenceBump: () => { throw new Error("simulated crash"); } } });
      const p = await plan(f);
      await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      await store.write(`forget-fences/${WS}.json`, { workspaceId: WS, lastOperationId: "mut_rival" }, { expectedGeneration: 0 });
      const report = await forgetter().reconcile();
      expect(report.quarantined).toHaveLength(1);
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });
  });

  describe("fence", () => {
    it("fails closed on a quarantined fence", async () => {
      fs.mkdirSync(rel("forget-fences"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(rel("forget-fences", `${WS}.json`), "broken", { mode: 0o600 });
      const before = snapshot(home);
      expect(await forgetter().plan(request())).toEqual({ status: "refused", reason: "FENCE_UNREADABLE" });
      expect(snapshot(home)).toEqual(before);
    });

    it("quarantines a fence whose identity does not match its path when the commit reads it", async () => {
      const f = forgetter();
      const p = await plan(f);
      fs.mkdirSync(rel("forget-fences"), { recursive: true, mode: 0o700 });
      await store.write(`forget-fences/${WS}.json`, { workspaceId: WS_OTHER, lastOperationId: "mut_x" }, { expectedGeneration: 0 });
      expect(await f.commit({ plan: p, idempotencyKey: "k" })).toEqual({ status: "refused", reason: "FENCE_UNREADABLE" });
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });
  });

  describe("through the commit engine", () => {
    const KEY = Buffer.alloc(32, 7);
    const tokenFor = (p: OperationPlan): string => issueApprovalToken(KEY, {
      planDigest: p.planDigest, operation: p.operation, workspaceId: p.workspaceId, incarnationId: p.incarnationId,
      scope: "workspace_forget", audience: "graft-daemon", issuedAt: "2026-12-05T23:30:00.000Z", expiresAt: "2026-12-06T00:30:00.000Z",
    });

    it("commits only an approved, submitted plan and refuses it as another tool", async () => {
      const f = forgetter();
      const engine = createOperationCommitEngine({
        store, approvals: createApprovalAdapter({ store, key: KEY, audience: "graft-daemon", now: () => T0 }), now: () => T0,
        executors: { forget: f.executor },
      });
      const p = await plan(f);
      expect(await engine.submitPlan(p)).toEqual({ ok: true, planId: p.planId });
      const req = { planId: p.planId, approvalToken: tokenFor(p) };
      expect(await engine.commitSpecialized("workspace_prune", req)).toMatchObject({ status: "refused", reason: "ALIAS_OPERATION_MISMATCH" });
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
      const done = await engine.commitSpecialized("workspace_forget", req);
      expect(done).toMatchObject({ status: "committed", replayed: false });
      if (done.status !== "committed") throw new Error("expected commit");
      expect(Object.keys(done.result as object).sort()).toEqual(["deleted", "failed"]);
      expect(exists("workspaces", WS, "metadata.json")).toBe(false);
      expect(await engine.commitSpecialized("workspace_forget", req)).toMatchObject({ status: "committed", replayed: true });
    });
  });

  describe("cold review of PR 537", () => {
    const postureLock = (): string => rel(...`${exclusionPostureLockPath(WS)}.lock`.split("/"));
    const ageLock = (ms: number): void => {
      const at = new Date(Date.now() - ms);
      fs.utimesSync(postureLock(), at, at);
    };
    const activeAndExcluded = async (): Promise<void> => {
      await store.write(`workspaces/${WS}/history-bindings/${HB}.json`, bindingRecord(WS, HB, HS, "active"), { expectedGeneration: 1 });
      await repos.exclusions.exclude(WS);
    };
    const bindingAndClaimExist = (): boolean[] =>
      [exists("workspaces", WS, "history-bindings", `${HB}.json`), exists("history-stores", `${HS}.json`)];
    async function crash(hooks: ForgetHooks): Promise<OperationPlan> {
      const f = forgetter({ journalStore: crashingStore(2), hooks });
      const p = await plan(f);
      await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      return p;
    }
    const crashNow = (): void => { throw new Error("simulated crash"); };

    describe("symlinked parent directories", () => {
      /** Moves a workspace directory outside the managed root and links to it. */
      const divert = (name: string): string => {
        const outside = path.join(tmp, "outside");
        fs.renameSync(rel("workspaces", WS, name), outside);
        fs.symlinkSync(outside, rel("workspaces", WS, name));
        return outside;
      };

      it("block the plan", async () => {
        divert("views");
        expect(await forgetter().plan(request())).toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: ["registry/unlisted"] });
      });

      it("are never deleted through when they appear mid-commit", async () => {
        const target = `registry/view/${seeded.viewId}`;
        let outside = "";
        const f = forgetter({ hooks: { beforeRemove: (t) => { if (t === target) outside = divert("views"); } } });
        expect(await f.commit({ plan: await plan(f), idempotencyKey: "k" })).toMatchObject({ status: "partial", failed: [target] });
        expect(fs.existsSync(path.join(outside, `${seeded.viewId}.json`))).toBe(true);
      });

      it("are never followed for registry metadata", async () => {
        const seen = await inspectRegistryRecord(home, { workspaceId: WS, incarnationId: INC });
        const outside = divert("incarnations");
        if (seen.status !== "ok") throw new Error("expected readable metadata");
        await expect(inspectRegistryRecord(home, { workspaceId: WS, incarnationId: INC })).rejects.toThrow("unsafe");
        await expect(removeRegistryRecordIf(home, { workspaceId: WS, incarnationId: INC }, seen.sha256)).rejects.toThrow("unsafe");
        expect(fs.existsSync(path.join(outside, INC, "metadata.json"))).toBe(true);
      });
    });

    describe("posture lock ownership", () => {
      it("stops when the lock expired and an include took it over", async () => {
        await activeAndExcluded();
        const f = forgetter({
          hooks: { beforeRemove: async (t) => {
            if (t !== `history/${HB}/binding`) return;
            ageLock(31_000);
            await repos.exclusions.include(WS);
          } },
        });
        const p = await plan(f);
        const r = await f.commit({ plan: p, idempotencyKey: "k" });
        if (r.status !== "partial") throw new Error(`expected partial: ${JSON.stringify(r)}`);
        expect(r.failed).toEqual(expect.arrayContaining([`history/${HB}/binding`, `history/${HB}/claim/${HS}`, "registry/workspace"]));
        expect([...r.deleted, ...r.failed].sort()).toEqual([...p.effects.targets].sort());
        expect(bindingAndClaimExist()).toEqual([true, true]);
        expect(exists("workspaces", WS, "metadata.json")).toBe(true);
      });

      it("stops when the lock is old enough to be taken over, even before anyone does", async () => {
        const f = forgetter({ hooks: { beforeRemove: (t) => { if (t === `history/${HB}/binding`) ageLock(31_000); } } });
        expect(await f.commit({ plan: await plan(f), idempotencyKey: "k" })).toMatchObject({ status: "partial" });
        expect(bindingAndClaimExist()).toEqual([true, true]);
      });

      it("renews the lock before every removal, so a long deletion keeps it", async () => {
        const ages: number[] = [];
        const f = forgetter({
          hooks: {
            beforeRemove: () => { ageLock(20_000); },
            afterRemove: () => { ages.push(Date.now() - fs.statSync(postureLock()).mtimeMs); },
          },
        });
        expect(await f.commit({ plan: await plan(f), idempotencyKey: "k" })).toMatchObject({ status: "committed" });
        expect(ages.length).toBeGreaterThan(5);
        expect(Math.max(...ages)).toBeLessThan(15_000);
      });

      it("refuses before the fence moves when the lock was lost during the recheck", async () => {
        const f = forgetter({ hooks: { beforeFenceBump: () => { ageLock(31_000); } } });
        const before = snapshot(rel("workspaces"));
        expect(await f.commit({ plan: await plan(f), idempotencyKey: "k" }))
          .toEqual({ status: "refused", reason: "OPERATION_PLAN_STALE", changed: ["lock:exclusion-posture"] });
        expect(snapshot(rel("workspaces"))).toEqual(before);
        expect(exists("forget-fences", `${WS}.json`)).toBe(false);
      });

      it("rechecks the posture before removing a binding or claim", async () => {
        await activeAndExcluded();
        const f = forgetter({
          hooks: { beforeRemove: async (t) => {
            // A writer that bypasses the posture lock.
            if (t === `history/${HB}/binding`) await store.write("exclusions/workspaces.json", { excludedWorkspaceIds: [] }, { expectedGeneration: 1 });
          } },
        });
        expect(await f.commit({ plan: await plan(f), idempotencyKey: "k" })).toMatchObject({ status: "partial" });
        expect(bindingAndClaimExist()).toEqual([true, true]);
      });

      it("recovery stops the same way", async () => {
        await activeAndExcluded();
        await crash({ afterFenceBump: crashNow });
        let aged = false;
        const slow: RecordStore = {
          ...store,
          read: store.read.bind(store),
          remove: async (r, opts) => {
            const done = await store.remove(r, opts);
            if (!aged && r.includes("/cache/")) {
              aged = true;
              ageLock(31_000);
              await repos.exclusions.include(WS);
            }
            return done;
          },
        };
        await forgetter({ store: slow }).reconcile();
        expect(aged).toBe(true);
        expect(bindingAndClaimExist()).toEqual([true, true]);
      });
    });

    describe("every workspace-linked record", () => {
      const VIEW = generateTypedId("view");
      const floor = `workspaces/${WS}/incarnations/${INC}/cache/epoch-floors/${VIEW}.json`;
      const session = `workspaces/${WS}/maintenance-sessions/${HB}.json`;
      const local = `workspaces/${WS}/history/${HB}/binding.json`;
      const seedExtras = async (): Promise<void> => {
        await store.write(floor, { schemaVersion: 1, workspaceId: WS, incarnationId: INC, workspaceViewId: VIEW, minEpoch: 3 }, { expectedGeneration: 0 });
        await store.write(session, {
          schemaVersion: 1, workspaceId: WS, historyBindingId: HB, sessionId: "ses_abc", state: "open",
          authorizedAt: T0.toISOString(), expiresAt: new Date(T0.getTime() + 1000).toISOString(), sequence: 0,
        }, { expectedGeneration: 0 });
        await store.write(local, { schemaVersion: 1, workspaceId: WS, historyBindingId: HB, historyStoreId: HS, storage: "repo-local", provider: PROVIDER }, { expectedGeneration: 0 });
        fs.writeFileSync(rel("workspaces", WS, "notes.txt"), "x", { mode: 0o600 });
        fs.writeFileSync(rel("workspaces", WS, "views", "Odd Name.json"), "x", { mode: 0o600 });
      };

      it("is deleted with its category or disclosed", async () => {
        await seedExtras();
        const f = forgetter();
        const p = await plan(f);
        expect(p.effects.targets).toEqual(expect.arrayContaining([`history/${HB}/session`, `history/${HB}/repo-local-binding`]));
        expect(p.residualRecords).toContainEqual({ kind: "cache-epoch-floor", retentionDays: 0, containsAbsolutePaths: false });
        expect(p.residualRecords).toContainEqual({ kind: "unrecognized-record", retentionDays: 0, containsAbsolutePaths: true });
        expect(p.effects.retainedArtifacts).toEqual(["unrecognized/notes.txt", "unrecognized/views/Odd Name.json"]);
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "committed" });
        expect(Object.keys(snapshot(rel("workspaces", WS))).sort())
          .toEqual([path.relative(`workspaces/${WS}`, floor), "notes.txt", path.join("views", "Odd Name.json")].sort());
      });

      it("blocks when a newly targeted record is one its owner would reject", async () => {
        await seedExtras();
        await store.write(session, { workspaceId: WS, historyBindingId: HB }, { expectedGeneration: 1 });
        await store.write(local, { workspaceId: WS, historyBindingId: HB }, { expectedGeneration: 1 });
        expect(await forgetter().plan(request()))
          .toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: [`history/${HB}/repo-local-binding`, `history/${HB}/session`].sort() });
      });

      it("discloses that an excluded workspace keeps its exclusion entry", async () => {
        const entry = { kind: "exclusion-entry", retentionDays: 0, containsAbsolutePaths: false };
        expect((await plan(forgetter())).residualRecords).not.toContainEqual(entry);
        await repos.exclusions.exclude(WS);
        expect((await plan(forgetter())).residualRecords).toContainEqual(entry);
      });

      for (const [name, file, category] of [
        ["workspace metadata", `workspaces/${WS}/metadata.json`, "registry"],
        ["incarnation metadata", `workspaces/${WS}/incarnations/${INC}/metadata.json`, "registry"],
        ["a provider manifest", `workspaces/${WS}/history/${HB}/store.json`, "history"],
        ["a store claim", `history-stores/${HS}.json`, "history"],
        ["a maintenance session", session, "history"],
      ] as const) {
        it(`blocks on a quarantined copy beside ${name}`, async () => {
          await seedExtras();
          fs.writeFileSync(rel(...`${file}.quarantine.1.x`.split("/")), "{", { mode: 0o600 });
          expect(await forgetter().plan(request())).toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: [`${category}/quarantined`] });
          const p = await plan(forgetter(), { registry: false, cache: true, history: false });
          expect(p.effects.retainedArtifacts).toContain(`${category}/quarantined`);
        });
      }
    });

    describe("authority that lapses during a commit", () => {
      it("before the fence moves deletes nothing", async () => {
        const before = snapshot(rel("workspaces"));
        const f = forgetter({ hooks: { beforeFenceBump: () => { allow = false; } } });
        expect(await f.commit({ plan: await plan(f), idempotencyKey: "k" })).toEqual({ status: "refused", reason: "UNAUTHORIZED" });
        expect(snapshot(rel("workspaces"))).toEqual(before);
        expect(exists("forget-fences", `${WS}.json`)).toBe(false);
      });

      it("after deletion began says so without store detail", async () => {
        const f = forgetter({ hooks: { afterFenceBump: () => { allow = false; } } });
        expect(await f.commit({ plan: await plan(f), idempotencyKey: "k" })).toEqual({ status: "undisclosed", reason: "AUTHORITY_LAPSED" });
        expect(exists("workspaces", WS, "metadata.json")).toBe(false);
      });

      it("after deletion began is not a refusal to the commit engine", async () => {
        const f = forgetter({ hooks: { afterFenceBump: () => { allow = false; } } });
        expect(await f.executor.commit({ plan: await plan(f), idempotencyKey: "k" }))
          .toEqual({ status: "committed", replayed: false, result: { undisclosed: "AUTHORITY_LAPSED" } });
      });
    });

    it("recovery keeps the records of a binding that was activated again", async () => {
      const claim = `history/${HB}/claim/${HS}`;
      await crash({ afterRemove: (t) => { if (t === claim) crashNow(); } });
      expect(bindingAndClaimExist()).toEqual([false, false]);
      // Claims and manifests carry no timestamp, so the replacements equal the reviewed records.
      await repos.historyStoreClaims.create({ historyStoreId: HS }, { historyStoreId: HS, historyBindingId: HB, workspaceId: WS, state: "claimed" });
      await repos.historyBindings.create({ workspaceId: WS, historyBindingId: HB }, bindingRecord(WS, HB, HS, "active"));
      const manifest = `workspaces/${WS}/history/${HB}/store.json`;
      await store.write(manifest, { schemaVersion: 1, workspaceId: WS, historyBindingId: HB, historyStoreId: HS, provider: PROVIDER, state: "initialized" }, { expectedGeneration: 0 });
      await forgetter().reconcile();
      expect(bindingAndClaimExist()).toEqual([true, true]);
      expect(exists(...manifest.split("/"))).toBe(true);
    });

    describe("a binding that was not in the reviewed plan", () => {
      const historyOnly = { registry: false, cache: false, history: true };
      const bindingRel = `workspaces/${WS}/history-bindings/${HB}.json`;
      /** An activation that stopped before its claim: its prerequisites exist, its binding does not. */
      const interrupted = async (f: WorkspaceForgetter): Promise<OperationPlan> => {
        fs.rmSync(rel(...bindingRel.split("/")));
        fs.rmSync(rel("history-stores", `${HS}.json`));
        const p = await plan(f, historyOnly);
        expect([...p.effects.targets].sort()).toEqual(dependants.filter((t) => !t.includes("/claim/")));
        return p;
      };
      /** The retry reuses the prerequisites unchanged and adds the claim and an active binding. */
      const finish = async (): Promise<void> => {
        await repos.historyStoreClaims.create({ historyStoreId: HS }, { historyStoreId: HS, historyBindingId: HB, workspaceId: WS, state: "claimed" });
        await repos.historyBindings.create({ workspaceId: WS, historyBindingId: HB }, bindingRecord(WS, HB, HS, "active"));
      };

      it("makes the plan stale", async () => {
        const f = forgetter();
        const p = await interrupted(f);
        await finish();
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
        expect(dependantFiles()).toEqual(ALL_KEPT);
        expect(exists("forget-fences", `${WS}.json`)).toBe(false);
      });

      it("makes the plan stale even when it is another binding than any reviewed target names", async () => {
        const f = forgetter();
        const p = await interrupted(f);
        const hb = generateTypedId("historyBinding");
        await repos.historyBindings.create({ workspaceId: WS, historyBindingId: hb }, bindingRecord(WS, hb, generateTypedId("historyStore"), "active"));
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
        expect(exists("workspaces", WS, "consent-authority", `${CA}.json`)).toBe(true);
      });

      it("keeps what it depends on when it lands during the deletion", async () => {
        let landed = false;
        const f = forgetter({ hooks: { beforeRemove: async () => { if (!landed) { landed = true; await finish(); } } } });
        const p = await interrupted(f);
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "partial", deleted: [] });
        expect(dependantFiles()).toEqual(ALL_KEPT);
      });

      it("keeps what it depends on when it lands before recovery", async () => {
        const f = forgetter({ journalStore: crashingStore(2), hooks: { afterFenceBump: crashNow } });
        const p = await interrupted(f);
        await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
        await finish();
        await forgetter().reconcile();
        expect(dependantFiles()).toEqual(ALL_KEPT);
      });
    });

    it("keeps everything a binding depends on when the binding cannot be removed", async () => {
      const target = `history/${HB}/binding`;
      const f = forgetter({ hooks: { beforeRemove: (t) => { if (t === target) throw new Error("disk"); } } });
      const r = await f.commit({ plan: await plan(f), idempotencyKey: "k" });
      if (r.status !== "partial") throw new Error(`expected partial: ${JSON.stringify(r)}`);
      expect([...r.failed].sort()).toEqual([target, ...dependants].sort());
      expect(dependantFiles()).toEqual(ALL_KEPT);
    });

    it("a crash between two history removals leaves no binding without its dependants", async () => {
      let removed = 0;
      await crash({ afterRemove: (t) => { if (t.startsWith("history/")) { removed += 1; crashNow(); } } });
      expect(removed).toBe(1);
      expect(exists("workspaces", WS, "history-bindings", `${HB}.json`)).toBe(false);
    });

    describe("recovery beside a live commit", () => {
      it("returns the settled record when recovery records the outcome first", async () => {
        let raced = false;
        const slow: RecordStore = {
          ...store,
          read: store.read.bind(store),
          write: async (r, data, opts) => {
            if (!raced && (data as { state?: unknown }).state === "committed") {
              raced = true;
              expect((await forgetter().reconcile()).committed).toHaveLength(1);
            }
            return store.write(r, data, opts);
          },
        };
        const f = forgetter({ journalStore: slow });
        const p = await plan(f);
        const r = await f.commit({ plan: p, idempotencyKey: "k" });
        expect(raced).toBe(true);
        if (r.status !== "committed") throw new Error(`expected committed: ${JSON.stringify(r)}`);
        expect([...r.deleted].sort()).toEqual([...p.effects.targets].sort());
      });

      it("leaves an operation alone while its commit holds the posture lock", async () => {
        const impatient = createRecordStore({ root: home, lockWaitMs: 20 });
        const reports: unknown[] = [];
        const f = forgetter({ hooks: { beforeFenceBump: async () => { reports.push(await forgetter({ store: impatient }).reconcile()); } } });
        const p = await plan(f);
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "committed", replayed: false });
        expect(reports).toEqual([{ committed: [], aborted: [], quarantined: [], corrupt: [], pending: [expect.stringMatching(/^mut_/)] }]);
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "committed", replayed: true });
      });

      it("stops a commit whose operation it aborted before the commit got the lock", async () => {
        let raced = false;
        const late: RecordStore = {
          ...store,
          read: store.read.bind(store),
          withLock: async (r, body) => {
            if (r === exclusionPostureLockPath(WS) && !raced) {
              raced = true;
              expect((await forgetter().reconcile()).aborted).toHaveLength(1);
            }
            return store.withLock(r, body);
          },
        };
        const f = forgetter({ store: late });
        const p = await plan(f);
        const before = snapshot(rel("workspaces"));
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
        expect(raced).toBe(true);
        expect(snapshot(rel("workspaces"))).toEqual(before);
        // The aborted operation is retryable, as any aborted operation is.
        expect(await forgetter().commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "committed", replayed: false });
      });
    });
  });

  describe("review findings (PR 537)", () => {
    const viewRel = (): string => `workspaces/${WS}/views/${seeded.viewId}.json`;

    it("recovery keeps a replacement record recreated at the reviewed generation", async () => {
      const viewTarget = `registry/view/${seeded.viewId}`;
      const f = forgetter({
        journalStore: crashingStore(2),
        hooks: { afterRemove: (t) => { if (t === viewTarget) throw new Error("simulated crash"); } },
      });
      const p = await plan(f);
      await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      expect(exists("workspaces", WS, "views", `${seeded.viewId}.json`)).toBe(false);
      // A writer recreates the same record: generation restarts at 1, payload differs.
      expect(await store.write(viewRel(), { workspaceId: WS, viewId: seeded.viewId, replacement: true }, { expectedGeneration: 0 })).toEqual({ generation: 1 });
      await forgetter().reconcile();
      const kept = await store.read(viewRel(), (v): v is Record<string, unknown> => typeof v === "object" && v !== null);
      expect(kept).toMatchObject({ status: "ok", generation: 1, data: { replacement: true } });
      // A target already absent still counts as done.
      expect(exists("workspaces", WS, "observations", `${seeded.observationId}.json`)).toBe(false);
    });

    it("refuses before deleting when the workspace is included after the posture check", async () => {
      await store.write(`workspaces/${WS}/history-bindings/${HB}.json`, bindingRecord(WS, HB, HS, "active"), { expectedGeneration: 1 });
      await repos.exclusions.exclude(WS);
      const removals: string[] = [];
      // A writer that bypasses the posture lock: the post-fence recheck still refuses.
      const bypassInclude = async (): Promise<void> => {
        const cur = await store.read("exclusions/workspaces.json", (v): v is unknown => true);
        if (cur.status !== "ok") throw new Error("expected exclusions");
        await store.write("exclusions/workspaces.json", { excludedWorkspaceIds: [] }, { expectedGeneration: cur.generation });
      };
      const f = forgetter({ hooks: { beforeFenceBump: bypassInclude, beforeRemove: (t) => { removals.push(t); } } });
      const p = await plan(f);
      expect(p.preconditions["exclusion"]).toBe("excluded");
      const r = await f.commit({ plan: p, idempotencyKey: "k" });
      expect(r).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE", changed: ["precondition:exclusion"] });
      expect(removals).toEqual([]);
      expect(exists("workspaces", WS, "history-bindings", `${HB}.json`)).toBe(true);
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });

    it("an include attempted mid-deletion takes effect only after the reviewed set is gone", async () => {
      await store.write(`workspaces/${WS}/history-bindings/${HB}.json`, bindingRecord(WS, HB, HS, "active"), { expectedGeneration: 1 });
      await repos.exclusions.exclude(WS);
      const events: string[] = [];
      let requested: (v: "requested") => void = () => undefined;
      const lockRequested = new Promise<"requested">((resolve) => { requested = resolve; });
      const includer = createRecordRepositories({
        ...store,
        read: store.read.bind(store),
        withLock: (r, body) => {
          if (r === exclusionPostureLockPath(WS)) requested("requested");
          return store.withLock(r, (hold) => { events.push("include holds the lock"); return body(hold); });
        },
      });
      let include: Promise<void> = Promise.resolve();
      let first: string | undefined;
      const f = forgetter({
        hooks: {
          beforeRemove: async (t) => {
            if (t !== `history/${HB}/maintenance`) return;
            include = includer.exclusions.include(WS);
            // An include that skips the lock returns without ever requesting it.
            first = await Promise.race([lockRequested, include.then(() => "returned")]);
          },
          afterRemove: (t) => { events.push(t); },
        },
      });
      const p = await plan(f);
      try {
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "committed" });
      } finally {
        await include;
      }
      expect(first).toBe("requested");
      expect(events).toHaveLength(p.effects.targets.length + 1);
      expect(events[events.length - 1]).toBe("include holds the lock");
      expect(await createExclusionPolicy(repos).status({ workspaceId: WS })).not.toBe("excluded");
    });

    it("recovery does not delete when the workspace was included after the fence bump", async () => {
      await store.write(`workspaces/${WS}/history-bindings/${HB}.json`, bindingRecord(WS, HB, HS, "active"), { expectedGeneration: 1 });
      await repos.exclusions.exclude(WS);
      const f = forgetter({
        journalStore: crashingStore(2),
        hooks: { afterFenceBump: () => { throw new Error("simulated crash"); } },
      });
      const p = await plan(f);
      await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      await repos.exclusions.include(WS);
      const report = await forgetter().reconcile();
      expect(report.committed).toEqual([]);
      expect(exists("workspaces", WS, "history-bindings", `${HB}.json`)).toBe(true);
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });

    it("plainCopy rejects a NaN node bound", () => {
      expect(() => plainCopy({ a: 1 }, Number.NaN)).toThrow(RangeError);
    });

    /** Crashes a commit right after its fence bump, leaving a prepared operation for recovery. */
    async function crashAfterBump(select = SELECT_ALL): Promise<OperationPlan> {
      const f = forgetter({ journalStore: crashingStore(2), hooks: { afterFenceBump: () => { throw new Error("simulated crash"); } } });
      const p = await plan(f, select);
      await expect(f.commit({ plan: p, idempotencyKey: "k" })).rejects.toThrow("simulated crash");
      return p;
    }

    it("recovery deletes only while it holds the posture lock", async () => {
      const p = await crashAfterBump();
      const events: string[] = [];
      let requested: (v: "requested") => void = () => undefined;
      let removed: (v: "removed") => void = () => undefined;
      const lockRequested = new Promise<"requested">((resolve) => { requested = resolve; });
      const firstRemoval = new Promise<"removed">((resolve) => { removed = resolve; });
      const observed: RecordStore = {
        ...store,
        read: store.read.bind(store),
        withLock: (r, body) => {
          if (r !== exclusionPostureLockPath(WS)) return store.withLock(r, body);
          events.push("requested");
          requested("requested");
          return store.withLock(r, async (hold) => {
            events.push("acquired");
            try { return await body(hold); } finally { events.push("released"); }
          });
        },
        remove: (r, opts) => { events.push("remove"); removed("removed"); return store.remove(r, opts); },
      };
      let free: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { free = resolve; });
      let held: () => void = () => undefined;
      const holding = new Promise<void>((resolve) => { held = resolve; });
      const holder = store.withLock(exclusionPostureLockPath(WS), async () => { held(); await gate; });
      await holding;
      const recovery = forgetter({ store: observed }).reconcile();
      try {
        // A recovery that skips the lock reaches its first removal without ever requesting it.
        expect(await Promise.race([lockRequested, firstRemoval])).toBe("requested");
        events.push("holder releases");
      } finally {
        free();
        await holder;
        await recovery;
      }
      expect((await recovery).committed).toHaveLength(1);
      const recordTargets = p.effects.targets.filter((t) => t !== "registry/workspace" && !t.startsWith("registry/incarnation/"));
      expect(events).toEqual(["requested", "holder releases", "acquired", ...recordTargets.map(() => "remove"), "released"]);
      expect(exists("workspaces", WS, "history-bindings", `${HB}.json`)).toBe(false);
    });

    it("recovery deletes nothing when another forget moved the fence while it waited for the lock", async () => {
      await crashAfterBump();
      const rival: RecordStore = {
        ...store,
        read: store.read.bind(store),
        withLock: async (r, body) => {
          // Lands after recovery read the fence and before it holds the lock.
          await store.write(`forget-fences/${WS}.json`, { workspaceId: WS, lastOperationId: "mut_rival" }, { expectedGeneration: 1 });
          return store.withLock(r, body);
        },
      };
      const survivors = (): Record<string, string> =>
        Object.fromEntries(Object.entries(snapshot(home)).filter(([k]) => !k.startsWith("journal") && !k.startsWith("forget-fences")));
      const before = survivors();
      const report = await forgetter({ store: rival }).reconcile();
      expect(report.quarantined).toHaveLength(1);
      expect(report.committed).toEqual([]);
      expect(survivors()).toEqual(before);
    });

    it("refuses a plan that expires while its targets are being read", async () => {
      let clock = T0;
      const slow: RecordStore = {
        ...store,
        read: async (r, guard, opts) => {
          const seen = await store.read(r, guard, opts);
          if (r === viewRel()) clock = new Date(T0.getTime() + 3_600_000);
          return seen;
        },
      };
      const p = await plan(forgetter());
      const r = await forgetter({ store: slow, now: () => clock }).commit({ plan: p, idempotencyKey: "k" });
      expect(clock).not.toBe(T0);
      expect(r).toEqual({ status: "refused", reason: "OPERATION_PLAN_STALE", changed: ["expired"] });
      expect(exists("forget-fences", `${WS}.json`)).toBe(false);
      expect(exists("workspaces", WS, "metadata.json")).toBe(true);
    });

    for (const [target, file] of [
      ["a record", () => rel("workspaces", WS, "views", `${seeded.viewId}.json`)],
      ["registry metadata", () => rel("workspaces", WS, "metadata.json")],
    ] as const) {
      it(`reports ${target} that vanishes during the commit as failed, not deleted`, async () => {
        const name = target === "a record" ? `registry/view/${seeded.viewId}` : "registry/workspace";
        const f = forgetter({ hooks: { beforeRemove: (t) => { if (t === name) fs.rmSync(file()); } } });
        const p = await plan(f);
        const r = await f.commit({ plan: p, idempotencyKey: "k" });
        if (r.status !== "partial") throw new Error(`expected partial: ${JSON.stringify(r)}`);
        expect(r.failed).toEqual([name]);
        expect([...r.deleted].sort()).toEqual(p.effects.targets.filter((t) => t !== name).sort());
      });
    }

    const malformed: [string, string, () => string, string][] = [
      ["binding", "provider", () => `workspaces/${WS}/history-bindings/${HB}.json`, `history/${HB}/binding`],
      ["manifest", "historyStoreId", () => `workspaces/${WS}/history/${HB}/store.json`, `history/${HB}/manifest`],
      ["store claim", "state", () => `history-stores/${HS}.json`, `history/${HB}/claim/${HS}`],
      ["maintenance registration", "mode", () => `workspaces/${WS}/maintenance/${HB}.json`, `history/${HB}/maintenance`],
      ["consent authority", "state", () => `workspaces/${WS}/consent-authority/${CA}.json`, `history/consent/${CA}`],
    ];
    for (const [name, field, file, target] of malformed) {
      it(`blocks on a ${name} its owning service would reject and leaves it in place`, async () => {
        const full = rel(...file().split("/"));
        const envelope = JSON.parse(fs.readFileSync(full, "utf8")) as { data: Record<string, unknown> };
        expect(Object.hasOwn(envelope.data, field)).toBe(true);
        envelope.data = Object.fromEntries(Object.entries(envelope.data).filter(([k]) => k !== field));
        fs.writeFileSync(full, JSON.stringify(envelope), { mode: 0o600 });
        const before = snapshot(home);
        const r = await forgetter().plan(request());
        expect(r).toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: [target] });
        expect(snapshot(home)).toEqual(before);
      });
    }

    describe("a store claim whose binding was never written", () => {
      const ORPHAN_HB = generateTypedId("historyBinding");
      const ORPHAN_HS = generateTypedId("historyStore");
      const orphan = `history/${ORPHAN_HB}/claim/${ORPHAN_HS}`;
      const historyOnly = { registry: false, cache: false, history: true };
      const claim = { historyStoreId: ORPHAN_HS, historyBindingId: ORPHAN_HB, workspaceId: WS, state: "claimed" };
      const writeBinding = async (): Promise<void> => {
        await repos.historyBindings.create({ workspaceId: WS, historyBindingId: ORPHAN_HB }, bindingRecord(WS, ORPHAN_HB, ORPHAN_HS, "paused"));
      };

      it("is planned and deleted, and other workspaces' claims are not named", async () => {
        await repos.historyStoreClaims.create({ historyStoreId: ORPHAN_HS }, claim);
        const f = forgetter();
        const p = await plan(f, historyOnly);
        expect(p.effects.targets).toContain(orphan);
        expect(JSON.stringify(p)).not.toContain(HS_OTHER);
        expect(p.residualRecords.map((x) => x.kind)).not.toContain("history-claim-unreadable");
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "committed" });
        expect(exists("history-stores", `${ORPHAN_HS}.json`)).toBe(false);
        expect(exists("history-stores", `${HS_OTHER}.json`)).toBe(true);
      });

      it("is not deleted at a generation or content that was not reviewed", async () => {
        await repos.historyStoreClaims.create({ historyStoreId: ORPHAN_HS }, claim);
        const f = forgetter();
        const p = await plan(f, historyOnly);
        fs.rmSync(rel("history-stores", `${ORPHAN_HS}.json`));
        await repos.historyStoreClaims.create({ historyStoreId: ORPHAN_HS }, { ...claim, state: "released" });
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
        expect(exists("history-stores", `${ORPHAN_HS}.json`)).toBe(true);
      });

      it("makes the plan stale when the interrupted activation finishes after review", async () => {
        await repos.historyStoreClaims.create({ historyStoreId: ORPHAN_HS }, claim);
        const f = forgetter();
        const p = await plan(f, historyOnly);
        await writeBinding();
        expect(await f.commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE", changed: ["precondition:digests", "precondition:generations", "targets"] });
        expect(exists("history-stores", `${ORPHAN_HS}.json`)).toBe(true);
        expect(exists("workspaces", WS, "history-bindings", `${HB}.json`)).toBe(true);
      });

      it("is kept when its binding lands between the recheck and the removal", async () => {
        await repos.historyStoreClaims.create({ historyStoreId: ORPHAN_HS }, claim);
        const f = forgetter({ hooks: { beforeRemove: async (t) => { if (t === orphan) await writeBinding(); } } });
        const r = await f.commit({ plan: await plan(f, historyOnly), idempotencyKey: "k" });
        expect(r).toMatchObject({ status: "partial", failed: [orphan] });
        expect(exists("history-stores", `${ORPHAN_HS}.json`)).toBe(true);
      });

      it("blocks when the claim is ours but malformed", async () => {
        const { state: _state, ...partial } = claim;
        await repos.historyStoreClaims.create({ historyStoreId: ORPHAN_HS }, partial);
        expect(await forgetter().plan(request(historyOnly))).toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: [orphan] });
      });

      it("is disclosed without a name when its owner cannot be read", async () => {
        fs.writeFileSync(rel("history-stores", `${ORPHAN_HS}.json`), "nope", { mode: 0o600 });
        const before = snapshot(home);
        const p = await plan(forgetter(), historyOnly);
        expect(p.residualRecords).toContainEqual({ kind: "history-claim-unreadable", retentionDays: 0, containsAbsolutePaths: false });
        expect(JSON.stringify(p)).not.toContain(ORPHAN_HS);
        expect(snapshot(home)).toEqual(before);
      });
    });

    it.skipIf(process.platform === "win32")("discloses a non-private receipt as unreadable instead of failing the plan", async () => {
      const receipt = rel("consent", `rcpt_${WS.slice(3, 12)}.json`);
      fs.chmodSync(receipt, 0o644);
      const before = snapshot(home);
      const p = await plan(forgetter(), { registry: true, cache: false, history: false });
      expect(p.residualRecords).toContainEqual({ kind: "consent-audit-unreadable", retentionDays: 0, containsAbsolutePaths: true });
      expect(p.residualRecords.map((x) => x.kind)).not.toContain("consent-audit");
      expect(snapshot(home)).toEqual(before);
    });

    it("leaves a claim that cannot be removed where a fresh plan finds it", async () => {
      const claim = `history/${HB}/claim/${HS}`;
      const f = forgetter({ hooks: { beforeRemove: (t) => { if (t === claim) throw new Error("disk"); } } });
      const r = await f.commit({ plan: await plan(f), idempotencyKey: "k" });
      expect(r).toMatchObject({ status: "partial", failed: [claim] });
      expect(exists("history-stores", `${HS}.json`)).toBe(true);
      const fresh = await plan(forgetter(), { registry: false, cache: false, history: true });
      expect(fresh.effects.targets).toEqual([claim]);
      expect(await forgetter().commit({ plan: fresh, idempotencyKey: "k2" })).toMatchObject({ status: "committed" });
      expect(exists("history-stores", `${HS}.json`)).toBe(false);
    });

    it("recovery leaves a claim that cannot be removed where a fresh plan finds it", async () => {
      await crashAfterBump();
      // The claim changes so its guarded removal fails during recovery.
      await store.write(`history-stores/${HS}.json`, { historyStoreId: HS, historyBindingId: HB, workspaceId: WS, state: "claimed", touched: true }, { expectedGeneration: 1 });
      await forgetter().reconcile();
      expect(exists("history-stores", `${HS}.json`)).toBe(true);
      const fresh = await plan(forgetter(), { registry: false, cache: false, history: true });
      expect(fresh.effects.targets).toEqual([`history/${HB}/claim/${HS}`]);
    });

    describe("store ownership of a surviving binding", () => {
      const key = { workspaceId: WS, historyBindingId: HB };
      const owner = { status: "bound", historyBindingId: HB, workspaceId: WS };

      it("keeps everything the binding depends on when it changed during the commit", async () => {
        const bindings = createHistoryBindingService(repos, () => T0);
        const f = forgetter({ hooks: { beforeRemove: async (t) => { if (t === `history/${HB}/binding`) await bindings.pause(key); } } });
        const r = await f.commit({ plan: await plan(f), idempotencyKey: "k" });
        if (r.status !== "partial") throw new Error(`expected partial: ${JSON.stringify(r)}`);
        expect([...r.failed].sort()).toEqual([`history/${HB}/binding`, ...dependants].sort());
        expect(dependantFiles()).toEqual(ALL_KEPT);
        expect(await bindings.query(key)).toMatchObject({ status: "readable" });
        expect(await bindings.storeOwner(HS)).toEqual(owner);
      });

      it("keeps everything the binding depends on when it changed before recovery", async () => {
        const bindings = createHistoryBindingService(repos, () => T0);
        await crashAfterBump();
        await bindings.pause(key);
        await forgetter().reconcile();
        expect(dependantFiles()).toEqual(ALL_KEPT);
        expect(await bindings.query(key)).toMatchObject({ status: "readable" });
        expect(await bindings.storeOwner(HS)).toEqual(owner);
      });

      it("keeps an activation retry out between the last binding check and the claim removal", async () => {
        const hb = generateTypedId("historyBinding");
        const hs = generateTypedId("historyStore");
        await repos.historyStoreClaims.create({ historyStoreId: hs }, { historyStoreId: hs, historyBindingId: hb, workspaceId: WS, state: "claimed" });
        const { lifecycle: _l, availability: _a, pauseReason: _p, schemaVersion: _s, ...input } = bindingRecord(WS, hb, hs, "paused");
        const activate = async (lockWaitMs: number): Promise<string> => {
          const service = createHistoryBindingService(createRecordRepositories(createRecordStore({ root: home, lockWaitMs })), () => T0);
          try {
            await service.activate(input as unknown as HistoryBindingInput);
            return "activated";
          } catch (error: unknown) {
            return error instanceof Error && error.message.startsWith("Timed out waiting for record lock") ? "waiting" : String(error);
          }
        };
        const seen: string[] = [];
        const racing: RecordStore = {
          ...store,
          read: store.read.bind(store),
          remove: async (r, opts) => {
            if (r === `history-stores/${hs}.json`) seen.push(await activate(20));
            return store.remove(r, opts);
          },
        };
        const p = await plan(forgetter(), { registry: false, cache: false, history: true });
        expect(await forgetter({ store: racing }).commit({ plan: p, idempotencyKey: "k" })).toMatchObject({ status: "committed" });
        expect(seen).toEqual(["waiting"]);
        // Once forget is done the retry claims the store again: binding and claim exist together.
        expect(await activate(10_000)).toBe("activated");
        expect(await createHistoryBindingService(repos).storeOwner(hs)).toEqual({ status: "bound", historyBindingId: hb, workspaceId: WS });
      });
    });

    it("other consumers of the shared journal leave a crashed forget for forget to recover", async () => {
      await crashAfterBump();
      for (const other of [
        createExclusionLifecycle({ root: home, now: () => T0, authorize: () => true }),
        createCachePruner({ root: home, now: () => T0 }),
        createActivationService({ root: home, now: () => T0 }),
      ]) {
        expect(await other.reconcile()).toEqual({ committed: [], aborted: [], quarantined: [], corrupt: [] });
      }
      expect((await forgetter().reconcile()).committed).toHaveLength(1);
      expect(exists("workspaces", WS, "metadata.json")).toBe(false);
    });

    it("discloses a receipt the consent service would reject as unreadable", async () => {
      const file = rel("consent", `rcpt_${WS.slice(3, 12)}.json`);
      const envelope = JSON.parse(fs.readFileSync(file, "utf8")) as { data: Record<string, unknown> };
      fs.writeFileSync(file, JSON.stringify({ ...envelope, data: { ...envelope.data, containsAbsolutePaths: true } }), { mode: 0o600 });
      const p = await plan(forgetter());
      expect(p.residualRecords).toContainEqual({ kind: "consent-audit-unreadable", retentionDays: 0, containsAbsolutePaths: true });
      expect(p.residualRecords.map((x) => x.kind)).not.toContain("consent-audit");
    });

    it("registry metadata removal is excluded while a record-store writer is replacing the file", async () => {
      const key = { workspaceId: WS, incarnationId: INC };
      const reviewed = await inspectRegistryRecord(home, key);
      if (reviewed.status !== "ok") throw new Error("expected readable metadata");
      let duringWrite: string | undefined;
      const writer = createIncarnationRecords({
        root: home,
        hooks: {
          // The writer holds the record lock here, between its generation check and the rename.
          beforeRename: async () => {
            duringWrite = await removeRegistryRecordIf(home, key, reviewed.sha256, { lockWaitMs: 20 })
              .catch((error: unknown) => (error instanceof Error && error.message.startsWith("Timed out waiting for record lock") ? "locked out" : String(error)));
          },
        },
      });
      await writer.transition(WS, INC, "suspect", { reason: "moved", expectedGeneration: 1 });
      expect(duringWrite).toBe("locked out");
      expect(await removeRegistryRecordIf(home, key, reviewed.sha256)).toBe("changed");
      expect(await createIncarnationRecords({ root: home }).get(WS, INC)).toMatchObject({ status: "ok", data: { incarnationStatus: "suspect" } });
      const updated = await inspectRegistryRecord(home, key);
      if (updated.status !== "ok") throw new Error("expected readable metadata");
      expect(await removeRegistryRecordIf(home, key, updated.sha256)).toBe("removed");
      expect(exists("workspaces", WS, "incarnations", INC, "metadata.json")).toBe(false);
    });

    it("removing absent registry metadata creates no directory", async () => {
      const incarnationId = generateTypedId("incarnation");
      expect(await removeRegistryRecordIf(home, { workspaceId: WS, incarnationId }, "0".repeat(64))).toBe("absent");
      expect(exists("workspaces", WS, "incarnations", incarnationId)).toBe(false);
    });

    it("blocks on plain workspace metadata that fails the registry schema", async () => {
      fs.writeFileSync(rel("workspaces", WS, "metadata.json"), JSON.stringify({ workspaceId: WS }), { mode: 0o600 });
      expect(await forgetter().plan(request())).toMatchObject({ status: "blocked", reason: "STATE_UNREADABLE", targets: ["registry/workspace"] });
    });

    it("blocks on an incarnation envelope whose body fails the incarnation schema", async () => {
      const file = rel("workspaces", WS, "incarnations", INC, "metadata.json");
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, generation: 1, data: { workspaceId: WS, incarnationId: INC } }), { mode: 0o600 });
      expect(await forgetter().plan(request())).toMatchObject({ status: "blocked", reason: "STATE_UNREADABLE", targets: [`registry/incarnation/${INC}`] });
    });

    it("blocks on an incarnation envelope with an unsupported envelope", async () => {
      const file = rel("workspaces", WS, "incarnations", INC, "metadata.json");
      const env = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      fs.writeFileSync(file, JSON.stringify({ ...env, schemaVersion: 2 }), { mode: 0o600 });
      expect(await forgetter().plan(request())).toMatchObject({ status: "blocked", reason: "STATE_UNREADABLE", targets: [`registry/incarnation/${INC}`] });
    });

    it("reports quarantined workspace and incarnation metadata as unreadable and moves nothing", async () => {
      fs.renameSync(rel("workspaces", WS, "metadata.json"), rel("workspaces", WS, "metadata.json.quarantine.1.x"));
      fs.renameSync(rel("workspaces", WS, "incarnations", INC_B, "metadata.json"), rel("workspaces", WS, "incarnations", INC_B, "metadata.json.quarantine.1.x"));
      const before = snapshot(home);
      expect(await forgetter().plan(request())).toEqual({
        status: "blocked", reason: "STATE_UNREADABLE", targets: [`registry/incarnation/${INC_B}`, "registry/workspace"].sort(),
      });
      expect(snapshot(home)).toEqual(before);
    });

    it.skipIf(process.platform === "win32")("classifies a non-private record under its category instead of aborting", async () => {
      const target = `cache/${INC}/outlines/${seeded.artifacts[0]!}`;
      fs.chmodSync(rel(...artifactFile(WS, INC, "outlines", seeded.artifacts[0]!)), 0o644);
      expect((await forgetter().plan(request({ registry: true, cache: false, history: true }))).status).toBe("planned");
      expect(await forgetter().plan(request())).toEqual({ status: "blocked", reason: "STATE_UNREADABLE", targets: [target] });
    });

    it("blocks only a selected category whose listing fails and discloses an unselected one", async () => {
      fs.rmSync(rel("workspaces", WS, "history"), { recursive: true });
      fs.writeFileSync(rel("workspaces", WS, "history"), "not a directory", { mode: 0o600 });
      const p = await plan(forgetter(), { registry: false, cache: true, history: false });
      expect(p.effects.targets.every((t) => t.startsWith("cache/"))).toBe(true);
      expect(p.effects.retainedArtifacts).toContain("history/unlisted");
      expect(await forgetter().plan(request())).toMatchObject({ status: "blocked", reason: "STATE_UNREADABLE", targets: ["history/unlisted"] });
    });

    it("refuses a plan the commit parser could not accept", async () => {
      const at = (maxPlanNodes: number): WorkspaceForgetter =>
        createWorkspaceForgetter({ root: home, now: () => T0, authorize: () => true, maxPlanNodes });
      const nodes = (v: unknown): number => {
        let n = 1;
        if (typeof v === "object" && v !== null) for (const x of Object.values(v as Record<string, unknown>)) n += nodes(x);
        return n;
      };
      const cacheOnly = { registry: false, cache: true, history: false };
      const fits = await at(100_000).plan(request(cacheOnly));
      if (fits.status !== "planned") throw new Error("expected a plan");
      const size = nodes(fits.plan);
      // The whole plan counts (retained artifacts and residuals included), at the exact bound.
      expect((await at(size).plan(request(cacheOnly))).status).toBe("planned");
      expect(await at(size - 1).plan(request(cacheOnly))).toEqual({ status: "refused", reason: "PLAN_TOO_LARGE" });
    });
  });
});
