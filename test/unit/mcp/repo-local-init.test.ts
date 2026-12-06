import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OperationPlan } from "../../../src/contracts/operation-plan.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import {
  createRepoLocalInitService,
  type RepoLocalInitHooks,
  type RepoLocalInitInput,
} from "../../../src/mcp/repo-local-init.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { buildRepoLocalTrackPlan, buildTrackPlan } from "../../../src/mcp/track-plan.js";

const PROVIDER = { kind: "echo-native", adapter: "echo" } as const;

describe("repo-local initialize and bind", () => {
  let tmp: string;
  let home: string;
  let repo: string;
  let clock: Date;
  let sessions: SessionGrantRegistry;
  let caps: ResourceCapabilityStore;
  let credential: string;
  let grantId: string;
  const ws = generateTypedId("workspace");
  const hb = generateTypedId("historyBinding");
  const hs = generateTypedId("historyStore");

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-rli-")));
    home = path.join(tmp, "home");
    repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    clock = new Date("2026-06-19T00:30:00.000Z");
    sessions = new SessionGrantRegistry({ nowMs: () => clock.getTime() });
    caps = new ResourceCapabilityStore(sessions);
    const issued = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
    credential = issued.credential;
    grantId = issued.grantId;
    caps.attach(grantId, mutate(ws));
    basePlan = planFor();
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const mutate = (id: string) => ({ capability: "workspace-mutate-target", resource: { kind: "workspace", ids: [id] }, actions: ["mutate"] });
  const service = (hooks?: RepoLocalInitHooks, root = home, capabilities = caps) =>
    createRepoLocalInitService({ root, now: () => clock, capabilities, ...(hooks === undefined ? {} : { hooks }) });

  const planFor = (workspaceId = ws, historyBindingId = hb, over: Record<string, unknown> = {}): OperationPlan => {
    const r = buildRepoLocalTrackPlan({
      workspaceId,
      incarnationId: generateTypedId("incarnation"),
      trackingScopeId: generateTypedId("trackingScope"),
      historyBindingId,
      scope: { root: ".", include: ["**"], exclude: [] },
      entries: [{ path: "src/a.ts", bytes: 10 }],
      maintenanceMode: "session-bound",
      grantEpoch: 1,
      retentionDays: 30,
      storage: "repo-local",
      consent: { scope: "repo-local-history", targetWriteAcknowledged: true },
      maxFileBytes: 1_000_000,
      createdAt: "2026-06-19T00:00:00.000Z",
      expiresAt: "2026-06-19T01:00:00.000Z",
      ...over,
    } as never);
    if (!r.ok) throw new Error(r.reason);
    return r.plan;
  };
  let basePlan: OperationPlan;
  const request = (over: Partial<RepoLocalInitInput> = {}, key = "key-1"): RepoLocalInitInput => ({
    credential,
    idempotencyKey: key,
    plan: basePlan,
    repoRoot: repo,
    binding: { workspaceId: ws, historyBindingId: hb, historyStoreId: hs, provider: { ...PROVIDER } },
    ...over,
  });

  const tree = (dir: string, base = dir): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      const rel = path.relative(base, full);
      return e.isDirectory() ? [rel + "/", ...tree(full, base)] : [rel];
    }).sort();
  const noTarget = (): void => { expect(fs.existsSync(path.join(repo, ".graft"))).toBe(false); };
  const bindingKey = { workspaceId: ws, historyBindingId: hb };

  it("writes exactly the planned targets and a manifest with no local identity", async () => {
    const svc = service();
    const result = await svc.initialize(request());
    expect(result).toMatchObject({ status: "committed", replayed: false });
    expect(tree(repo)).toEqual([
      ".graft/", ".graft/history/", `.graft/history/${hb}/`, `.graft/history/${hb}/provider/`, ".graft/manifest.json",
    ]);
    const raw = fs.readFileSync(path.join(repo, ".graft/manifest.json"), "utf8");
    const manifest = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(manifest).sort()).toEqual(["historyStoreId", "kind", "providerDir", "provider", "schemaVersion"].sort());
    expect(manifest["historyStoreId"]).toBe(hs);
    expect(manifest["providerDir"]).toBe(`history/${hb}/provider`);
    for (const local of [ws, tmp, home, repo]) expect(raw).not.toContain(local);
    const binding = await svc.readBinding(bindingKey);
    expect(binding).toMatchObject({ status: "ok", data: { workspaceId: ws, historyBindingId: hb, historyStoreId: hs, storage: "repo-local" } });
    expect(await svc.readManifest(repo)).toMatchObject({ status: "ok", manifest: { historyStoreId: hs } });
  });

  describe("denials before any write", () => {
    const managedPlan = (): OperationPlan => {
      const r = buildTrackPlan({
        workspaceId: ws, incarnationId: generateTypedId("incarnation"), trackingScopeId: generateTypedId("trackingScope"),
        historyBindingId: hb, scope: { root: ".", include: ["**"], exclude: [] }, entries: [{ path: "a.ts", bytes: 1 }],
        maintenanceMode: "session-bound", grantEpoch: 1, retentionDays: 30, storage: "graft-managed", maxFileBytes: 1_000_000,
        createdAt: "2026-06-19T00:00:00.000Z", expiresAt: "2026-06-19T01:00:00.000Z",
      } as never);
      if (!r.ok) throw new Error(r.reason);
      return r.plan;
    };
    const cases: readonly (readonly [string, () => RepoLocalInitInput, string])[] = [
      ["a managed plan", () => request({ plan: managedPlan() }), "NOT_REPO_LOCAL"],
      ["a plan for another workspace", () => request({ plan: planFor(generateTypedId("workspace")) }), "PLAN_MISMATCH"],
      ["a plan for another binding", () => request({ plan: planFor(ws, generateTypedId("historyBinding")) }), "PLAN_MISMATCH"],
      ["tampered write targets", () => request({ plan: { ...planFor(), effects: { ...planFor().effects, targets: [".graft/other"] } } }), "PLAN_MISMATCH"],
      ["a non-string store id", () => request({ binding: { workspaceId: ws, historyBindingId: hb, historyStoreId: 7 as never, provider: { ...PROVIDER } } }), "INVALID_INPUT"],
      ["an unknown binding field", () => request({ binding: { workspaceId: ws, historyBindingId: hb, historyStoreId: hs, provider: { ...PROVIDER }, extra: 1 } as never }), "INVALID_INPUT"],
      ["an inherited binding field", () => request({ binding: Object.assign(Object.create({ historyStoreId: hs }) as object, { workspaceId: ws, historyBindingId: hb, provider: { ...PROVIDER } }) as never }), "INVALID_INPUT"],
      ["a relative repo root", () => request({ repoRoot: "repo" }), "INVALID_INPUT"],
      ["a missing repo root", () => request({ repoRoot: path.join(tmp, "nope") }), "INVALID_INPUT"],
    ];
    for (const [name, build, reason] of cases) {
      it(`refuses ${name}`, async () => {
        const result = await service().initialize(build());
        expect(result).toMatchObject({ status: "refused", reason });
        noTarget();
        expect(await service().readBinding(bindingKey)).toEqual({ status: "absent" });
      });
    }
    it("refuses without the capability, with another workspace's capability and after revocation", async () => {
      const bare = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
      expect(await service().initialize(request({ credential: bare.credential }))).toMatchObject({ status: "refused", reason: "NOT_AUTHORIZED" });
      caps.attach(bare.grantId, mutate(generateTypedId("workspace")));
      expect(await service().initialize(request({ credential: bare.credential }))).toMatchObject({ status: "refused", reason: "NOT_AUTHORIZED" });
      sessions.revoke(grantId);
      expect(await service().initialize(request())).toMatchObject({ status: "refused", reason: "NOT_AUTHORIZED" });
      noTarget();
    });
    it("refuses an expired plan", async () => {
      clock = new Date("2026-06-19T02:00:00.000Z");
      const issued = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
      caps.attach(issued.grantId, mutate(ws));
      expect(await service().initialize(request({ credential: issued.credential }))).toMatchObject({ status: "refused", reason: "OPERATION_PLAN_STALE" });
      noTarget();
    });
  });

  describe("target conflicts and unsafe targets", () => {
    const manifestBody = (over: Record<string, unknown> = {}) => JSON.stringify({
      schemaVersion: 1, kind: "graft-repo-local-history", historyStoreId: generateTypedId("historyStore"),
      provider: { ...PROVIDER }, providerDir: `history/${hb}/provider`, ...over,
    });
    const plant = (body: string) => {
      fs.mkdirSync(path.join(repo, ".graft"));
      fs.writeFileSync(path.join(repo, ".graft/manifest.json"), body);
    };

    it("never adopts a manifest with a different store id and writes no binding", async () => {
      plant(manifestBody());
      const before = fs.readFileSync(path.join(repo, ".graft/manifest.json"), "utf8");
      const result = await service().initialize(request());
      expect(result).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
      expect((result as { detail?: string }).detail).toContain("MANIFEST_CONFLICT");
      expect(fs.readFileSync(path.join(repo, ".graft/manifest.json"), "utf8")).toBe(before);
      expect(await service().readBinding(bindingKey)).toEqual({ status: "absent" });
    });
    it("never adopts a manifest naming another provider directory", async () => {
      plant(manifestBody({ historyStoreId: hs, providerDir: `history/${generateTypedId("historyBinding")}/provider` }));
      const result = await service().initialize(request());
      expect((result as { detail?: string }).detail).toContain("MANIFEST_CONFLICT");
    });
    for (const [name, body] of [
      ["invalid JSON", "{nope"], ["an array", "[]"], ["an extra field", manifestBody({ historyStoreId: hs, extra: true })],
      ["a non-string store id", manifestBody({ historyStoreId: 5 })], ["a wrong kind", manifestBody({ historyStoreId: hs, kind: "x" })],
    ] as const) {
      it(`refuses a manifest with ${name} and leaves it untouched`, async () => {
        plant(body);
        const result = await service().initialize(request());
        expect(result).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
        expect(fs.readFileSync(path.join(repo, ".graft/manifest.json"), "utf8")).toBe(body);
        expect(await service().readManifest(repo)).toMatchObject({ status: "invalid" });
        expect(await service().readBinding(bindingKey)).toEqual({ status: "absent" });
      });
    }
    it("refuses a symlinked .graft and writes nothing through it", async () => {
      const elsewhere = path.join(tmp, "elsewhere");
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, path.join(repo, ".graft"));
      expect(await service().initialize(request())).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(await service().readManifest(repo)).toMatchObject({ status: "invalid" });
    });
    it("refuses a symlinked history directory and a symlinked manifest", async () => {
      const elsewhere = path.join(tmp, "elsewhere");
      fs.mkdirSync(elsewhere);
      fs.mkdirSync(path.join(repo, ".graft"));
      fs.symlinkSync(elsewhere, path.join(repo, ".graft/history"));
      expect(await service().initialize(request())).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      fs.rmSync(path.join(repo, ".graft/history"));
      fs.writeFileSync(path.join(elsewhere, "m.json"), manifestBody({ historyStoreId: hs }));
      fs.symlinkSync(path.join(elsewhere, "m.json"), path.join(repo, ".graft/manifest.json"));
      expect(await service().initialize(request({}, "key-2"))).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
      expect(await service().readBinding(bindingKey)).toEqual({ status: "absent" });
    });
    it("fails closed on a quarantined binding record instead of recreating it", async () => {
      const first = service();
      expect(await first.initialize(request())).toMatchObject({ status: "committed" });
      const store = createRecordStore({ root: home });
      await store.quarantine(`workspaces/${ws}/history/${hb}/binding.json`, "test");
      expect(await first.readBinding(bindingKey)).toMatchObject({ status: "quarantined" });
      const again = await first.initialize(request({}, "key-2"));
      expect(again).toMatchObject({ status: "refused" });
      expect(await first.readBinding(bindingKey)).toMatchObject({ status: "quarantined" });
    });
  });

  describe("records are validated against their key", () => {
    const put = async (data: unknown) => {
      const store = createRecordStore({ root: home });
      await store.write(`workspaces/${ws}/history/${hb}/binding.json`, data, { expectedGeneration: 0 });
    };
    const good = () => ({
      schemaVersion: 1, workspaceId: ws, historyBindingId: hb, historyStoreId: hs, storage: "repo-local", provider: { ...PROVIDER },
    });
    for (const [name, data] of [
      ["another workspace id", () => ({ ...good(), workspaceId: generateTypedId("workspace") })],
      ["another binding id", () => ({ ...good(), historyBindingId: generateTypedId("historyBinding") })],
      ["a non-string store id", () => ({ ...good(), historyStoreId: 3 })],
      ["an unknown field", () => ({ ...good(), extra: 1 })],
      ["managed storage", () => ({ ...good(), storage: "graft-managed" })],
    ] as const) {
      it(`quarantines a binding record with ${name}`, async () => {
        await put(data());
        expect(await service().readBinding(bindingKey)).toMatchObject({ status: "quarantined" });
        expect(await service().readBinding(bindingKey)).toMatchObject({ status: "quarantined" });
      });
    }
    it("accepts a well-formed record", async () => {
      await put(good());
      expect(await service().readBinding(bindingKey)).toMatchObject({ status: "ok" });
    });
  });

  describe("restart", () => {
    const never = (): Promise<void> => new Promise<void>(() => undefined);

    it("finishes a retry after a crash between the manifest and the binding", async () => {
      void service({ afterManifest: never }).initialize(request());
      await waitFor(() => fs.existsSync(path.join(repo, ".graft/manifest.json")));
      expect(await service().readBinding(bindingKey)).toEqual({ status: "absent" });

      const restarted = service();
      const report = await restarted.reconcile();
      expect(report.aborted).toHaveLength(1);
      const retry = await restarted.initialize(request());
      expect(retry).toMatchObject({ status: "committed", replayed: false });
      expect(await restarted.readBinding(bindingKey)).toMatchObject({ status: "ok", data: { historyStoreId: hs } });
      expect(tree(repo)).toEqual([
        ".graft/", ".graft/history/", `.graft/history/${hb}/`, `.graft/history/${hb}/provider/`, ".graft/manifest.json",
      ]);
    });
    it("commits on reconcile when the binding landed but the journal did not", async () => {
      void service({ afterBinding: never }).initialize(request());
      await waitFor(() => fs.existsSync(path.join(home, `workspaces/${ws}/history/${hb}/binding.json`)));
      const restarted = service();
      const report = await restarted.reconcile();
      expect(report.committed).toHaveLength(1);
      expect(await restarted.initialize(request())).toMatchObject({ status: "committed", replayed: true });
    });
    it("replays a committed key and refuses the key for a different plan", async () => {
      const svc = service();
      await svc.initialize(request());
      expect(await svc.initialize(request())).toMatchObject({ status: "committed", replayed: true });
      const other = planFor(ws, hb);
      expect(await svc.initialize(request({ plan: other }))).toMatchObject({ status: "refused", reason: "IDEMPOTENCY_KEY_REUSED" });
    });
  });

  describe("concurrency", () => {
    /** Releases every waiter once `count` have arrived; no timers involved. */
    const barrier = (count: number) => {
      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      return async () => { arrived += 1; if (arrived >= count) release(); await gate; };
    };

    it("lets exactly one of two different store ids win the manifest", async () => {
      const hooks = { beforeManifestPublish: barrier(2) };
      const other = generateTypedId("historyStore");
      const svc = service(hooks);
      const [a, b] = await Promise.all([
        svc.initialize(request({}, "key-a")),
        svc.initialize(request({ binding: { workspaceId: ws, historyBindingId: hb, historyStoreId: other, provider: { ...PROVIDER } } }, "key-b")),
      ]);
      const committed = [a, b].filter((r) => r.status === "committed");
      expect(committed).toHaveLength(1);
      const loser = [a, b].find((r) => r.status === "refused");
      expect(loser).toMatchObject({ reason: "APPLY_FAILED" });
      const manifest = await svc.readManifest(repo);
      const binding = await svc.readBinding(bindingKey);
      expect(manifest.status === "ok" && binding.status === "ok" && manifest.manifest.historyStoreId === binding.data.historyStoreId).toBe(true);
    });
    it("converges when two initializers use the same inputs", async () => {
      const svc = service({ beforeManifestPublish: barrier(2) });
      const [a, b] = await Promise.all([svc.initialize(request({}, "key-a")), svc.initialize(request({}, "key-b"))]);
      expect(a.status).toBe("committed");
      expect(b.status).toBe("committed");
      expect(await svc.readBinding(bindingKey)).toMatchObject({ status: "ok", data: { historyStoreId: hs } });
      expect(tree(path.join(repo, ".graft"))).not.toContainEqual(expect.stringContaining(".tmp"));
    });
  });

  describe("two clones", () => {
    it("reads the portable manifest from another installation and refuses to adopt it", async () => {
      await service().initialize(request());
      const homeB = path.join(tmp, "homeB");
      const wsB = generateTypedId("workspace");
      const hbB = generateTypedId("historyBinding");
      const sessionsB = new SessionGrantRegistry({ nowMs: () => clock.getTime() });
      const capsB = new ResourceCapabilityStore(sessionsB);
      const issued = sessionsB.issue({ roots: [repo], ttlMs: 3_600_000 });
      capsB.attach(issued.grantId, mutate(wsB));
      const svcB = service(undefined, homeB, capsB);
      expect(await svcB.readManifest(repo)).toMatchObject({ status: "ok", manifest: { historyStoreId: hs } });
      const result = await svcB.initialize({
        credential: issued.credential, idempotencyKey: "b", plan: planFor(wsB, hbB), repoRoot: repo,
        binding: { workspaceId: wsB, historyBindingId: hbB, historyStoreId: generateTypedId("historyStore"), provider: { ...PROVIDER } },
      });
      expect(result).toMatchObject({ status: "refused", reason: "APPLY_FAILED" });
      expect(await svcB.readBinding({ workspaceId: wsB, historyBindingId: hbB })).toEqual({ status: "absent" });
    });
  });
});

async function waitFor(check: () => boolean): Promise<void> {
  // Bounded polling of a filesystem effect that a never-settling hook leaves behind.
  for (let i = 0; i < 2000; i += 1) {
    if (check()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error("condition not reached");
}
