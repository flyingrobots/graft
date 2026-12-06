import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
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
});
