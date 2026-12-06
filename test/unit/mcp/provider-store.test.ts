import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import {
  ProviderStoreMismatchError,
  createProviderStoreService,
  type ProviderStoreInput,
} from "../../../src/mcp/provider-store.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

describe("managed provider-store initialization", () => {
  let tmp: string;
  let home: string;
  const ws = generateTypedId("workspace");
  const hb = generateTypedId("historyBinding");
  const ref = { workspaceId: ws, historyBindingId: hb };
  const posix = process.platform !== "win32";

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-ps-")));
    home = path.join(tmp, "home");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const input = (over: Partial<ProviderStoreInput> = {}): ProviderStoreInput => ({
    ...ref,
    historyStoreId: generateTypedId("historyStore"),
    provider: { kind: "echo-native", adapter: "echo" },
    ...over,
  });
  const svc = () => createProviderStoreService({ root: home });
  const storeDir = () => path.join(home, "workspaces", ws, "history", hb);
  const manifest = () => path.join(storeDir(), "store.json");
  const storedId = (): unknown =>
    (JSON.parse(fs.readFileSync(manifest(), "utf8")) as { data: Record<string, unknown> }).data["historyStoreId"];

  it("creates a private manifest and adapter directory, and validates after a restart", async () => {
    const i = input();
    expect(await svc().validate(ref)).toEqual({ status: "absent" });
    expect(await svc().initialize(i)).toEqual({ status: "initialized" });
    expect(fs.statSync(path.join(storeDir(), "provider")).isDirectory()).toBe(true);
    expect(fs.readdirSync(path.join(storeDir(), "provider"))).toEqual([]);
    expect(storedId()).toBe(i.historyStoreId);
    if (posix) {
      expect(fs.statSync(storeDir()).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(storeDir(), "provider")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(manifest()).mode & 0o777).toBe(0o600);
    }
    expect(await svc().validate(ref)).toEqual({ status: "valid" });
  });

  it("does not activate: no binding, no store claim", async () => {
    const i = input();
    await svc().initialize(i);
    const repos = createRecordRepositories(createRecordStore({ root: home }));
    const bindings = createHistoryBindingService(repos);
    expect(await bindings.query(ref)).toEqual({ status: "absent" });
    expect(await bindings.storeOwner(i.historyStoreId)).toEqual({ status: "free" });
  });

  it("is idempotent for the same identity and refuses a different one", async () => {
    const i = input();
    await svc().initialize(i);
    expect(await svc().initialize(i)).toEqual({ status: "already-initialized" });
    await expect(svc().initialize(input())).rejects.toBeInstanceOf(ProviderStoreMismatchError);
    await expect(svc().initialize({ ...i, provider: { kind: "git-warp-imported", adapter: "git-warp-import" } }))
      .rejects.toBeInstanceOf(ProviderStoreMismatchError);
    expect(storedId()).toBe(i.historyStoreId);
  });

  it("concurrent initializations of one identity create exactly one store", async () => {
    const i = input();
    const results = await Promise.all(Array.from({ length: 8 }, () => svc().initialize(i)));
    expect(results.filter((r) => r.status === "initialized")).toHaveLength(1);
    expect(results.filter((r) => r.status === "already-initialized")).toHaveLength(7);
    expect(await svc().validate(ref)).toEqual({ status: "valid" });
  });

  it("concurrent initializations with different store ids let exactly one win", async () => {
    const attempts = Array.from({ length: 6 }, () => input());
    const settled = await Promise.allSettled(attempts.map((a) => svc().initialize(a)));
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    const lost = settled.filter((s) => s.status === "rejected");
    expect(lost).toHaveLength(5);
    for (const l of lost) expect(l.reason).toBeInstanceOf(ProviderStoreMismatchError);
    const winner = attempts[settled.findIndex((s) => s.status === "fulfilled")];
    expect(storedId()).toBe(winner?.historyStoreId);
  });

  it("refuses malformed identifiers before writing anything", async () => {
    await expect(svc().initialize(input({ historyStoreId: "hs_nope" }))).rejects.toThrow();
    await expect(svc().initialize(input({ workspaceId: "../escape" }))).rejects.toThrow();
    await expect(svc().initialize(input({ historyBindingId: generateTypedId("workspace") }))).rejects.toThrow();
    await expect(svc().initialize(input({ provider: { kind: "echo-native", adapter: "git-warp-import" } }))).rejects.toThrow();
    expect(fs.existsSync(home)).toBe(false);
    await expect(svc().validate({ ...ref, workspaceId: "../escape" })).rejects.toThrow();
  });

  it("a directory without a manifest is uninitialized and a retry completes it", async () => {
    fs.mkdirSync(path.join(storeDir(), "provider"), { recursive: true, mode: 0o700 });
    expect(await svc().validate(ref)).toEqual({ status: "uninitialized" });
    expect(await svc().initialize(input())).toEqual({ status: "initialized" });
    expect(await svc().validate(ref)).toEqual({ status: "valid" });
  });

  it("a manifest whose provider directory is gone is invalid, and init repairs the directory", async () => {
    const i = input();
    await svc().initialize(i);
    fs.rmSync(path.join(storeDir(), "provider"), { recursive: true });
    expect((await svc().validate(ref)).status).toBe("invalid");
    expect(await svc().initialize(i)).toEqual({ status: "already-initialized" });
    expect(await svc().validate(ref)).toEqual({ status: "valid" });
  });

  it.each([
    ["an unknown field", (d: Record<string, unknown>) => ({ ...d, extra: 1 })],
    ["another workspace identity", (d: Record<string, unknown>) => ({ ...d, workspaceId: generateTypedId("workspace") })],
    ["a wrong state", (d: Record<string, unknown>) => ({ ...d, state: "initializing" })],
    ["a malformed store id", (d: Record<string, unknown>) => ({ ...d, historyStoreId: "hs_nope" })],
  ])("never validates a manifest with %s", async (_name, mutate) => {
    await svc().initialize(input());
    const good = JSON.parse(fs.readFileSync(manifest(), "utf8")) as { data: Record<string, unknown> };
    fs.writeFileSync(manifest(), JSON.stringify({ ...good, data: mutate(good.data) }));
    const result = await svc().validate(ref);
    expect(result.status).toBe("quarantined");
    await expect(svc().initialize(input())).rejects.toThrow();
  });

  it("quarantines a corrupt manifest rather than treating it as absent", async () => {
    await svc().initialize(input());
    fs.writeFileSync(manifest(), "{not json");
    expect((await svc().validate(ref)).status).toBe("quarantined");
    expect((await svc().validate(ref)).status).toBe("quarantined");
    await expect(svc().initialize(input())).rejects.toThrow();
  });

  it.runIf(posix)("a provider directory readable by others is invalid", async () => {
    await svc().initialize(input());
    fs.chmodSync(path.join(storeDir(), "provider"), 0o755);
    expect((await svc().validate(ref)).status).toBe("invalid");
  });

  it.runIf(posix)("refuses a symlinked path component", async () => {
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(home, "workspaces"), { recursive: true, mode: 0o700 });
    fs.symlinkSync(outside, path.join(home, "workspaces", ws));
    await expect(svc().initialize(input())).rejects.toThrow();
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.runIf(posix)("refuses a symlinked provider directory", async () => {
    const i = input();
    await svc().initialize(i);
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.rmSync(path.join(storeDir(), "provider"), { recursive: true });
    fs.symlinkSync(outside, path.join(storeDir(), "provider"));
    expect((await svc().validate(ref)).status).toBe("invalid");
    await expect(svc().initialize(i)).rejects.toThrow();
  });

  it("an initialized store can later be activated as a binding", async () => {
    const i = input();
    await svc().initialize(i);
    const repos = createRecordRepositories(createRecordStore({ root: home }));
    const bindings = createHistoryBindingService(repos);
    const b: HistoryBindingInput = {
      historyBindingId: hb,
      historyStoreId: i.historyStoreId,
      workspaceId: ws,
      incarnationId: generateTypedId("incarnation"),
      trackingScopeId: generateTypedId("trackingScope"),
      scope: { root: "docs/", include: ["**/*"], exclude: [] },
      storage: "graft-managed",
      provider: i.provider,
      watermark: { observedAt: new Date().toISOString() },
      coverage: { basis: "observed-events", continuity: "unknown" },
      trackingAuthorizationRef: "ta_456",
      consentAuthorityRecordId: generateTypedId("consentAuthority"),
    };
    await bindings.activate(b);
    expect((await bindings.query(ref)).status).toBe("readable");
    expect(await svc().validate(ref)).toEqual({ status: "valid" });
  });
});
