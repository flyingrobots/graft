import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { HistoryStoreBoundError, createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { RecordGenerationConflictError, createRecordStore } from "../../../src/mcp/record-store.js";

describe("history binding model", () => {
  let root: string;
  let storeRoot: string;
  let nowMs: number;
  const ws = generateTypedId("workspace");
  const hb = generateTypedId("historyBinding");
  const key = { workspaceId: ws, historyBindingId: hb };
  const iso = (ms: number) => new Date(ms).toISOString();

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-hb-")));
    storeRoot = path.join(root, "home");
    nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = () => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    return { repos, svc: createHistoryBindingService(repos, () => new Date(nowMs)) };
  };

  const input = (over: Partial<HistoryBindingInput> = {}): HistoryBindingInput => ({
    historyBindingId: hb,
    historyStoreId: generateTypedId("historyStore"),
    workspaceId: ws,
    incarnationId: generateTypedId("incarnation"),
    trackingScopeId: generateTypedId("trackingScope"),
    scope: { root: "docs/", include: ["**/*"], exclude: ["generated/**"] },
    storage: "graft-managed",
    provider: { kind: "echo-native", adapter: "echo" },
    watermark: { observedAt: iso(nowMs), commit: "abc123" },
    coverage: {
      basis: "git-history",
      from: { commit: "base123" },
      through: { commit: "abc123", observedAt: iso(nowMs) },
      continuity: "continuous",
    },
    trackingAuthorizationRef: "ta_456",
    consentAuthorityRecordId: generateTypedId("consentAuthority"),
    ...over,
  });

  it("activates a docs-only binding that reopens active and readable after a restart", async () => {
    const { svc } = open();
    await svc.activate(input());
    const again = open().svc;
    const result = await again.query(key);
    expect(result.status).toBe("readable");
    if (result.status !== "readable") return;
    expect(result.frozen).toBe(false);
    expect(result.binding.lifecycle).toBe("active");
    expect(result.binding.scope.root).toBe("docs/");
    expect(result.binding.consentAuthorityRecordId).toMatch(/^ca_/);
  });

  it("refuses malformed inputs before writing and refuses a second activation", async () => {
    const { svc, repos } = open();
    await expect(svc.activate(input({ historyStoreId: "hs_nope" }))).rejects.toThrow();
    await expect(svc.activate(input({ consentAuthorityRecordId: generateTypedId("historyStore") }))).rejects.toThrow();
    await expect(svc.activate(input({ watermark: { observedAt: "yesterday" } }))).rejects.toThrow();
    await expect(svc.activate(input({ scope: { root: "/etc", include: ["**/*"], exclude: [] } }))).rejects.toThrow();
    await expect(svc.activate(input({ scope: { root: "../x", include: ["**/*"], exclude: [] } }))).rejects.toThrow();
    expect((await repos.historyBindings.get(key)).status).toBe("absent");
    await svc.activate(input());
    await expect(svc.activate(input())).rejects.toBeInstanceOf(RecordGenerationConflictError);
  });

  it("reports an absent binding as absent, not as unavailable", async () => {
    expect(await open().svc.query(key)).toEqual({ status: "absent" });
  });

  it("advances the watermark and coverage and refuses a watermark that moves backwards", async () => {
    const { svc } = open();
    await svc.activate(input());
    const later = iso(nowMs + 1000);
    await svc.update(key, {
      watermark: { observedAt: later, commit: "def456" },
      coverage: { basis: "git-history", from: { commit: "base123" }, through: { commit: "def456", observedAt: later }, continuity: "continuous" },
    });
    const result = await open().svc.query(key);
    expect(result.status === "readable" && result.binding.watermark.commit).toBe("def456");
    await expect(svc.update(key, {
      watermark: { observedAt: iso(nowMs - 1000) },
      coverage: { basis: "git-history", continuity: "unknown" },
    })).rejects.toThrow(/backwards/);
  });

  it("pauses keeping history readable, reports it frozen with its watermark, and resumes", async () => {
    const { svc } = open();
    await svc.activate(input());
    await svc.pause(key);
    const paused = await open().svc.query(key);
    expect(paused.status).toBe("readable");
    if (paused.status !== "readable") return;
    expect(paused.frozen).toBe(true);
    expect(paused.binding.lifecycle).toBe("paused");
    expect(paused.binding.pauseReason).toBe("operator");
    expect(paused.binding.watermark.commit).toBe("abc123");
    await expect(svc.update(key, { watermark: { observedAt: iso(nowMs + 5) }, coverage: { basis: "observed-events", continuity: "gapped" } }))
      .rejects.toThrow(/paused/);
    await svc.resume(key);
    const active = await open().svc.query(key);
    expect(active.status === "readable" && active.frozen).toBe(false);
  });

  it("pauses automatically and durably when authority expires, and refuses updates and a lapsed resume", async () => {
    const { svc } = open();
    await svc.activate(input({ authorityExpiresAt: iso(nowMs + 60_000) }));
    nowMs += 61_000;
    await expect(svc.update(key, { watermark: { observedAt: iso(nowMs) }, coverage: { basis: "git-history", continuity: "continuous" } }))
      .rejects.toThrow(/paused|expired/);
    const fresh = open();
    const result = await fresh.svc.query(key);
    expect(result.status === "readable" && result.frozen).toBe(true);
    const stored = await fresh.repos.historyBindings.get(key);
    expect(stored.status === "ok" && stored.data["lifecycle"]).toBe("paused");
    expect(stored.status === "ok" && stored.data["pauseReason"]).toBe("authority-expired");
    await expect(svc.resume(key)).rejects.toThrow(/expired/);
    await svc.resume(key, { authorityExpiresAt: iso(nowMs + 60_000) });
    const resumed = await open().svc.query(key);
    expect(resumed.status === "readable" && resumed.frozen).toBe(false);
  });

  it("expiry is also applied by a plain query without any mutation call", async () => {
    const { svc } = open();
    await svc.activate(input({ authorityExpiresAt: iso(nowMs + 1000) }));
    nowMs += 2000;
    const result = await svc.query(key);
    expect(result.status === "readable" && result.frozen).toBe(true);
  });

  it("distinguishes unavailable and corrupt, and a corrupt binding is paused and cannot resume", async () => {
    const { svc } = open();
    await svc.activate(input());
    await svc.markUnavailable(key);
    expect((await svc.query(key)).status).toBe("unavailable");
    await svc.markCorrupt(key);
    const corrupt = await open().svc.query(key);
    expect(corrupt.status).toBe("corrupt");
    const stored = await open().repos.historyBindings.get(key);
    expect(stored.status === "ok" && stored.data["lifecycle"]).toBe("paused");
    await expect(svc.resume(key)).rejects.toThrow(/corrupt/);
  });

  it("markUnavailable never launders a corrupt binding", async () => {
    const { svc } = open();
    await svc.activate(input());
    await svc.markCorrupt(key);
    await svc.markUnavailable(key);
    expect((await svc.query(key)).status).toBe("corrupt");
  });

  it("refuses to resume a binding whose availability is not readable", async () => {
    const { svc } = open();
    await svc.activate(input());
    await svc.markUnavailable(key);
    await svc.pause(key);
    await expect(svc.resume(key)).rejects.toThrow(/readable/);
    expect((await svc.query(key)).status).toBe("unavailable");
  });

  it("refuses to update a binding that is unavailable", async () => {
    const { svc } = open();
    await svc.activate(input());
    await svc.markUnavailable(key);
    await expect(svc.update(key, {
      watermark: { observedAt: iso(nowMs + 1000), sequence: 1 },
      coverage: { basis: "observed-events", continuity: "continuous" },
    })).rejects.toThrow(/not readable/);
  });

  it("surfaces a record with an invalid lifecycle/availability pair as quarantined", async () => {
    const { svc, repos } = open();
    await svc.activate(input());
    const stored = await repos.historyBindings.get(key);
    if (stored.status !== "ok") throw new Error("setup");
    await repos.historyBindings.update(key, { ...stored.data, availability: "corrupt" }, stored.generation);
    expect((await open().svc.query(key)).status).toBe("quarantined");
  });

  it("loses no update when writers race, and a racing pause is never undone", async () => {
    await open().svc.activate(input());
    const writers = Array.from({ length: 6 }, () => open().svc);
    await Promise.all(writers.map((w, i) => w.update(key, {
      watermark: { observedAt: iso(nowMs + (i + 1) * 1000), sequence: i + 1 },
      coverage: { basis: "observed-events", continuity: "continuous" },
    }).catch((error: unknown) => {
      if (!(error instanceof Error) || !/backwards|paused/.test(error.message)) throw error;
    })));
    const result = await open().svc.query(key);
    expect(result.status === "readable" && result.binding.watermark.sequence).toBe(6);

    const racers = Array.from({ length: 4 }, () => open().svc);
    await Promise.all([
      racers[0]!.pause(key),
      ...racers.slice(1).map((w, i) => w.update(key, {
        watermark: { observedAt: iso(nowMs + 100_000 + i), sequence: 10 + i },
        coverage: { basis: "observed-events", continuity: "continuous" },
      }).catch(() => undefined)),
    ]);
    const final = await open().svc.query(key);
    expect(final.status === "readable" && final.frozen).toBe(true);
  });

  it("only writes under the store root", async () => {
    await open().svc.activate(input());
    const outside = fs.readdirSync(root).filter((n) => n !== "home");
    expect(outside).toEqual([]);
  });

  describe("one binding per physical store", () => {
    const other = () => generateTypedId("historyBinding");
    const keyOf = (workspaceId: string, historyBindingId: string) => ({ workspaceId, historyBindingId });

    it("refuses a second binding on a claimed store, in the same or another workspace, and writes nothing", async () => {
      const { svc, repos } = open();
      const first = input();
      await svc.activate(first);
      const sameWs = other();
      await expect(svc.activate(input({ historyBindingId: sameWs, historyStoreId: first.historyStoreId })))
        .rejects.toBeInstanceOf(HistoryStoreBoundError);
      const otherWs = generateTypedId("workspace");
      const otherBinding = other();
      await expect(open().svc.activate(input({
        workspaceId: otherWs, historyBindingId: otherBinding, historyStoreId: first.historyStoreId,
      }))).rejects.toBeInstanceOf(HistoryStoreBoundError);
      expect((await repos.historyBindings.get(keyOf(ws, sameWs))).status).toBe("absent");
      expect((await repos.historyBindings.get(keyOf(otherWs, otherBinding))).status).toBe("absent");
      expect(await open().svc.storeOwner(first.historyStoreId)).toEqual({
        status: "bound", historyBindingId: hb, workspaceId: ws,
      });
    });

    it("lets exactly one of many racing bindings win a store, across restarts", async () => {
      const store = generateTypedId("historyStore");
      const ids = Array.from({ length: 6 }, other);
      const results = await Promise.allSettled(ids.map((id) =>
        open().svc.activate(input({ historyBindingId: id, historyStoreId: store }))));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results) {
        if (r.status === "rejected") expect(r.reason).toBeInstanceOf(HistoryStoreBoundError);
      }
      const fresh = open();
      const owner = await fresh.svc.storeOwner(store);
      expect(owner.status).toBe("bound");
      const present = await Promise.all(ids.map(async (id) => (await fresh.repos.historyBindings.get(keyOf(ws, id))).status));
      expect(present.filter((s) => s === "ok")).toHaveLength(1);
    });

    it("keeps one store per binding and releases the loser's store when one binding id races two stores", async () => {
      const stores = [generateTypedId("historyStore"), generateTypedId("historyStore")];
      const results = await Promise.allSettled(stores.map((s) =>
        open().svc.activate(input({ historyStoreId: s }))));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const winner = await open().svc.query(key);
      expect(winner.status).toBe("readable");
      const owners = await Promise.all(stores.map((s) => open().svc.storeOwner(s)));
      expect(owners.filter((o) => o.status === "bound")).toHaveLength(1);
      const freeStore = stores.find((_, i) => owners[i]!.status === "free")!;
      await open().svc.activate(input({ historyBindingId: other(), historyStoreId: freeStore }));
      expect((await open().svc.storeOwner(freeStore)).status).toBe("bound");
    });

    it("refuses a rebinding to a different store without claiming it", async () => {
      const { svc } = open();
      await svc.activate(input());
      const second = generateTypedId("historyStore");
      await expect(svc.activate(input({ historyStoreId: second }))).rejects.toBeInstanceOf(RecordGenerationConflictError);
      expect(await svc.storeOwner(second)).toEqual({ status: "free" });
    });

    it("heals a claim left by a crash for the same binding and blocks other bindings meanwhile", async () => {
      const { svc, repos } = open();
      const wanted = input();
      await repos.historyStoreClaims.create(
        { historyStoreId: wanted.historyStoreId },
        { historyStoreId: wanted.historyStoreId, historyBindingId: hb, workspaceId: ws, state: "claimed" },
      );
      await expect(svc.activate(input({ historyBindingId: other(), historyStoreId: wanted.historyStoreId })))
        .rejects.toBeInstanceOf(HistoryStoreBoundError);
      await open().svc.activate(wanted);
      expect((await open().svc.query(key)).status).toBe("readable");
    });

    it("keeps the claim when a slow first activation loses to a healing retry of the same binding", async () => {
      const { repos } = open();
      const wanted = input();
      let started!: () => void;
      const reached = new Promise<void>((r) => { started = r; });
      let proceed!: () => void;
      const gate = new Promise<void>((r) => { proceed = r; });
      const slow = {
        ...repos,
        historyBindings: {
          ...repos.historyBindings,
          create: async (...args: Parameters<typeof repos.historyBindings.create>) => {
            started();
            await gate;
            return repos.historyBindings.create(...args);
          },
        },
      };
      const first = createHistoryBindingService(slow, () => new Date(nowMs)).activate(wanted);
      const firstOutcome = first.then(() => "ok", () => "failed");
      await reached;
      // The first activation still holds the store's lifecycle lock, so the retry gets in by
      // taking that lock over as stale, which is how this interleaving can still happen.
      const stale = new Date(Date.now() - 31_000);
      fs.utimesSync(path.join(storeRoot, "history-store-locks", `${wanted.historyStoreId}.json.lock`), stale, stale);
      await open().svc.activate(wanted);
      proceed();
      expect(await firstOutcome).toBe("failed");
      expect((await open().svc.query(key)).status).toBe("readable");
      expect(await open().svc.storeOwner(wanted.historyStoreId))
        .toEqual({ status: "bound", historyBindingId: hb, workspaceId: ws });
      await expect(open().svc.activate(input({ historyBindingId: other(), historyStoreId: wanted.historyStoreId })))
        .rejects.toBeInstanceOf(HistoryStoreBoundError);
    });

    it("creates no binding when its store lock went stale after the claim", async () => {
      const { repos } = open();
      const wanted = input();
      const lock = path.join(storeRoot, "history-store-locks", `${wanted.historyStoreId}.json.lock`);
      const stalled = {
        ...repos,
        historyStoreClaims: {
          ...repos.historyStoreClaims,
          create: async (...args: Parameters<typeof repos.historyStoreClaims.create>) => {
            const made = await repos.historyStoreClaims.create(...args);
            const at = new Date(Date.now() - 31_000);
            fs.utimesSync(lock, at, at);
            // A forget takes the stale lock over and, seeing no binding, removes the claim.
            const { historyStoreId } = wanted;
            await repos.withHistoryStoreLock({ historyStoreId }, () => {
              fs.rmSync(path.join(storeRoot, "history-stores", `${historyStoreId}.json`));
              return Promise.resolve();
            });
            return made;
          },
        },
      };
      await expect(createHistoryBindingService(stalled, () => new Date(nowMs)).activate(wanted)).rejects.toThrow(/store lock/);
      expect(await open().svc.query(key)).toEqual({ status: "absent" });
      // A retry starts over and holds both records.
      await open().svc.activate(wanted);
      expect(await open().svc.storeOwner(wanted.historyStoreId)).toMatchObject({ status: "bound" });
    });

    it("does not heal another workspace's claim even for the same binding id", async () => {
      const { svc, repos } = open();
      const wanted = input();
      const otherWs = generateTypedId("workspace");
      await repos.historyStoreClaims.create(
        { historyStoreId: wanted.historyStoreId },
        { historyStoreId: wanted.historyStoreId, historyBindingId: hb, workspaceId: otherWs, state: "claimed" },
      );
      await expect(svc.activate(wanted)).rejects.toBeInstanceOf(HistoryStoreBoundError);
      expect(await svc.query(key)).toEqual({ status: "absent" });
      expect(await svc.storeOwner(wanted.historyStoreId))
        .toEqual({ status: "bound", historyBindingId: hb, workspaceId: otherWs });
    });

    it("fails closed on a corrupt claim", async () => {
      const { svc } = open();
      const wanted = input();
      const dir = path.join(storeRoot, "history-stores");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${wanted.historyStoreId}.json`), "{not json");
      await expect(svc.activate(wanted)).rejects.toThrow();
      expect((await svc.query(key)).status).toBe("absent");
    });
  });
});
