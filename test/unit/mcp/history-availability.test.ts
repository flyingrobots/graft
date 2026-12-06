import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { createBindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

describe("history availability and corruption posture (G6.9)", () => {
  let root: string;
  let storeRoot: string;
  const nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  const ws = generateTypedId("workspace");
  const hb = generateTypedId("historyBinding");
  const key = { workspaceId: ws, historyBindingId: hb };
  const iso = (ms: number) => new Date(ms).toISOString();

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-hav-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = () => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const svc = createHistoryBindingService(repos, () => new Date(nowMs));
    return { repos, svc, selector: createBindingSelector(repos, svc) };
  };

  const input = (over: Partial<HistoryBindingInput> = {}): HistoryBindingInput => ({
    historyBindingId: hb,
    historyStoreId: generateTypedId("historyStore"),
    workspaceId: ws,
    incarnationId: generateTypedId("incarnation"),
    trackingScopeId: generateTypedId("trackingScope"),
    scope: { root: "docs/", include: ["**/*"], exclude: [] },
    storage: "graft-managed",
    provider: { kind: "echo-native", adapter: "echo" },
    watermark: { observedAt: iso(nowMs), commit: "abc123" },
    coverage: { basis: "git-history", continuity: "continuous" },
    trackingAuthorizationRef: "ta_456",
    consentAuthorityRecordId: generateTypedId("consentAuthority"),
    ...over,
  });

  const probe = (v: string) => () => Promise.resolve(v as "readable");

  const bindingDir = () => path.join(storeRoot, "workspaces", ws, "history-bindings");
  const quarantineCopies = () =>
    fs.readdirSync(bindingDir()).filter((n) => n.startsWith(`${hb}.json.quarantine.`));

  /** Writes a record that parses and carries the right identity but breaks the binding model. */
  const breakModel = async () => {
    const { repos } = open();
    const stored = await repos.historyBindings.get(key);
    if (stored.status !== "ok") throw new Error("setup");
    await repos.historyBindings.update(key, { ...stored.data, availability: "corrupt" }, stored.generation);
  };

  describe("quarantine of a model-violating record", () => {
    it("moves the record aside once and keeps reporting quarantined, never absent", async () => {
      await open().svc.activate(input());
      await breakModel();
      const first = await open().svc.query(key);
      expect(first.status).toBe("quarantined");
      expect(fs.existsSync(path.join(bindingDir(), `${hb}.json`))).toBe(false);
      expect(quarantineCopies()).toHaveLength(1);
      // A later read, in a fresh process, still fails closed instead of reporting "no binding".
      expect((await open().svc.query(key)).status).toBe("quarantined");
      expect(quarantineCopies()).toHaveLength(1);
    });

    it("quarantines exactly once when readers race", async () => {
      await open().svc.activate(input());
      await breakModel();
      const results = await Promise.all(Array.from({ length: 6 }, () => open().svc.query(key)));
      expect(results.every((r) => r.status === "quarantined")).toBe(true);
      expect(quarantineCopies()).toHaveLength(1);
    });

    it("refuses to create over a quarantined binding even when the read raced past it", async () => {
      await open().svc.activate(input());
      await breakModel();
      await open().svc.query(key);
      const { repos } = open();
      const stored = { ...input(), schemaVersion: 1, lifecycle: "active", availability: "readable" };
      await expect(repos.historyBindings.create(key, stored)).rejects.toThrow(/quarantined copy/);
      expect(fs.existsSync(path.join(bindingDir(), `${hb}.json`))).toBe(false);
    });

    it("refuses to re-activate or mutate a quarantined binding", async () => {
      await open().svc.activate(input());
      await breakModel();
      await open().svc.query(key);
      await expect(open().svc.activate(input())).rejects.toThrow();
      expect((await open().svc.query(key)).status).toBe("quarantined");
      await expect(open().svc.pause(key)).rejects.toThrow(/quarantined/);
      await expect(open().svc.markReadable(key)).rejects.toThrow(/quarantined/);
      expect((await open().repos.historyBindings.get(key)).status).toBe("quarantined");
    });
  });

  describe("markReadable", () => {
    it("restores unavailable to readable and leaves a pause in place", async () => {
      const { svc } = open();
      await svc.activate(input());
      await svc.markUnavailable(key);
      await svc.pause(key);
      await open().svc.markReadable(key);
      const r = await open().svc.query(key);
      expect(r.status).toBe("readable");
      if (r.status === "readable") expect(r.frozen).toBe(true);
    });

    it("is a no-op on a readable binding and refuses a corrupt one", async () => {
      const { svc } = open();
      await svc.activate(input());
      await svc.markReadable(key);
      expect((await svc.query(key)).status).toBe("readable");
      await svc.markCorrupt(key);
      await expect(svc.markReadable(key)).rejects.toThrow(/corrupt/);
      expect((await svc.query(key)).status).toBe("corrupt");
    });

    it("never overwrites corruption when a corrupt mark races it", async () => {
      await open().svc.activate(input());
      await open().svc.markUnavailable(key);
      await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
        i % 2 === 0 ? open().svc.markReadable(key) : open().svc.markCorrupt(key)));
      const r = await open().svc.query(key);
      expect(r.status).toBe("corrupt");
      const stored = await open().repos.historyBindings.get(key);
      expect(stored.status === "ok" && stored.data["lifecycle"]).toBe("paused");
    });
  });

  describe("assess", () => {
    it.each([
      ["readable", "readable"],
      ["unavailable", "unavailable"],
      ["corrupt", "corrupt"],
    ] as const)("maps a %s probe verdict to %s", async (verdict, status) => {
      const { svc } = open();
      await svc.activate(input());
      await svc.markUnavailable(key);
      const r = await open().svc.assess(key, probe(verdict));
      expect(r.status).toBe(status);
      expect((await open().svc.query(key)).status).toBe(status);
    });

    it("treats a throwing or unknown probe as unavailable, never corrupt or readable", async () => {
      const { svc } = open();
      await svc.activate(input());
      expect((await svc.assess(key, () => Promise.reject(new Error("io")))).status).toBe("unavailable");
      await svc.markReadable(key);
      expect((await svc.assess(key, probe("fine") as never)).status).toBe("unavailable");
      await svc.markReadable(key);
      expect((await svc.assess(key, probe("inherited") as never)).status).toBe("unavailable");
    });

    it("does not launder a corrupt binding on a readable verdict", async () => {
      const { svc } = open();
      await svc.activate(input());
      await svc.markCorrupt(key);
      expect((await svc.assess(key, probe("readable"))).status).toBe("corrupt");
      expect((await svc.assess(key, probe("unavailable"))).status).toBe("corrupt");
    });

    it("reports an absent binding as absent and rejects a non-string ID", async () => {
      const { svc } = open();
      expect((await svc.assess(key, probe("readable"))).status).toBe("absent");
      await expect(svc.assess({ workspaceId: ws, historyBindingId: 7 as never }, probe("readable"))).rejects.toThrow();
    });
  });

  describe("selection codes", () => {
    const select = (req: Record<string, unknown>) =>
      open().selector.select({ workspaceId: ws, ...req } as never);

    it("separates HISTORY_UNAVAILABLE from the corruption code and never widens", async () => {
      const { svc } = open();
      await svc.activate(input());
      await svc.markUnavailable(key);
      const unavailable = await select({ historyBindingId: hb });
      expect(unavailable.status === "unavailable" && unavailable.code).toBe("HISTORY_UNAVAILABLE");
      await svc.markCorrupt(key);
      const corrupt = await select({ historyBindingId: hb });
      expect(corrupt.status === "unavailable" && corrupt.code).toBe("HISTORY_CORRUPT");
    });

    it("reports a quarantined record as the corruption code", async () => {
      await open().svc.activate(input());
      await breakModel();
      const r = await select({ historyBindingId: hb });
      expect(r.status === "unavailable" && r.code).toBe("HISTORY_CORRUPT");
      const scoped = await select({ scope: { root: "docs/", include: ["**/*"], exclude: [] } });
      expect(scoped.status === "unavailable" && scoped.code).toBe("HISTORY_CORRUPT");
    });

    it("rejects inherited and unknown request fields and non-string IDs", async () => {
      await open().svc.activate(input());
      const inherited = Object.create({ historyBindingId: hb }) as Record<string, unknown>;
      inherited["workspaceId"] = ws;
      await expect(open().selector.select(inherited as never)).rejects.toThrow();
      await expect(select({ historyBindingId: hb, extra: 1 })).rejects.toThrow();
      await expect(select({ historyBindingId: 7 })).rejects.toThrow();
    });
  });
});
