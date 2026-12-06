import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorkspaceRecordRegistry,
  type WorkspaceMetadata,
} from "../../../src/mcp/workspace-record-registry.js";

const ID_A = "ws_abcdefghijklmnopqrstuvwxyz";
const ID_B = "ws_bcdefghijklmnopqrstuvwxyza";

function meta(workspaceId: string, extra: Record<string, unknown> = {}): WorkspaceMetadata {
  return {
    schemaVersion: 1,
    workspaceId,
    displayName: "graft",
    canonicalRoot: "/work/graft",
    sanitizedRemotes: ["github.com:flyingrobots/graft.git"],
    incarnationId: "wi_current",
    historyBindingIds: [],
    storage: { registry: "graft-managed", cache: "graft-managed" },
    createdAt: "2026-06-18T00:00:00.000Z",
    lastObservedAt: "2026-06-18T00:00:00.000Z",
    retention: { cachePolicy: "derived-content", workspaceBudgetBytes: 1024, ttlDays: 30 },
    ...extra,
  } as WorkspaceMetadata;
}

describe("workspace record registry", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-wr-")));
    home = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("creates a workspace and reopens it from a fresh registry", async () => {
    const first = createWorkspaceRecordRegistry({ root: home });
    expect(await first.create(meta(ID_A))).toEqual({ status: "created" });
    const reopened = createWorkspaceRecordRegistry({ root: home });
    expect(await reopened.get(ID_A)).toMatchObject({ status: "ok", data: meta(ID_A) });
    expect(fs.existsSync(path.join(home, "workspaces", ID_A, "metadata.json"))).toBe(true);
  });

  it("keeps the first record when the same id is created again", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    await registry.create(meta(ID_A));
    expect(await registry.create(meta(ID_A, { displayName: "other" }))).toEqual({ status: "exists" });
    const got = await registry.get(ID_A);
    expect(got.status === "ok" && got.data.displayName).toBe("graft");
  });

  it("refuses ids that are not typed workspace ids and creates nothing", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    for (const bad of ["../escape", "ws_short", "ws_ABCDEFGHIJKLMNOPQRSTUVWXYZ", "ws_a/b" + "c".repeat(30), ""]) {
      await expect(registry.create(meta(bad))).rejects.toThrow();
      await expect(registry.get(bad)).rejects.toThrow();
    }
    expect(fs.existsSync(home)).toBe(false);
    expect(fs.existsSync(path.join(root, "escape"))).toBe(false);
  });

  it("refuses history lifecycle fields and an id that differs from the directory", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    for (const field of ["recordState", "exclusionPolicy", "historyStoreId", "history", "trackingAuthorization"]) {
      await expect(registry.create(meta(ID_A, { [field]: "x" }))).rejects.toThrow();
    }
    await expect(registry.create(meta(ID_A, { historyBindingIds: "hb" }))).rejects.toThrow();
    expect(await registry.get(ID_A)).toEqual({ status: "absent" });
  });

  it("quarantines a stored record whose id differs from its directory", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    await registry.create(meta(ID_B));
    fs.mkdirSync(path.join(home, "workspaces", ID_A), { mode: 0o700 });
    fs.copyFileSync(
      path.join(home, "workspaces", ID_B, "metadata.json"),
      path.join(home, "workspaces", ID_A, "metadata.json"),
    );
    expect((await registry.get(ID_A)).status).toBe("quarantined");
    expect(await registry.get(ID_A)).toEqual({ status: "absent" });
  });

  it("quarantines a corrupt record on read and lists it", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    await registry.create(meta(ID_A));
    await registry.create(meta(ID_B));
    fs.writeFileSync(path.join(home, "workspaces", ID_A, "metadata.json"), "{nope", { mode: 0o600 });
    const listed = await registry.list();
    expect(listed.workspaces.map((w) => w.workspaceId)).toEqual([ID_B]);
    expect(listed.quarantined.map((q) => q.workspaceId)).toEqual([ID_A]);
    expect(await registry.get(ID_A)).toEqual({ status: "absent" });
  });

  it("quarantines explicitly, hides the record and preserves its bytes", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    await registry.create(meta(ID_A));
    const file = path.join(home, "workspaces", ID_A, "metadata.json");
    const before = fs.readFileSync(file, "utf8");
    const result = await registry.quarantine(ID_A, "operator request");
    expect(result.status).toBe("quarantined");
    expect(await registry.get(ID_A)).toEqual({ status: "absent" });
    const kept = fs.readdirSync(path.dirname(file)).filter((n) => n.includes(".quarantine."));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(file), kept[0] ?? ""), "utf8")).toBe(before);
    expect(await registry.quarantine(ID_A, "again")).toEqual({ status: "absent" });
  });

  it("lists records after restart and ignores non-id entries", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    await registry.create(meta(ID_B));
    await registry.create(meta(ID_A));
    fs.mkdirSync(path.join(home, "workspaces", "not-an-id"), { mode: 0o700 });
    const listed = await createWorkspaceRecordRegistry({ root: home }).list();
    expect(listed.workspaces.map((w) => w.workspaceId)).toEqual([ID_A, ID_B]);
    expect(listed.quarantined).toEqual([]);
  });

  it("lists an empty registry before anything exists", async () => {
    expect(await createWorkspaceRecordRegistry({ root: home }).list()).toEqual({ workspaces: [], quarantined: [] });
  });

  it("lets exactly one of many concurrent creates win", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => createWorkspaceRecordRegistry({ root: home }).create(meta(ID_A))),
    );
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.status === "exists")).toHaveLength(7);
    expect((await registry.list()).workspaces).toHaveLength(1);
  });

  it("writes only inside the registry root", async () => {
    const registry = createWorkspaceRecordRegistry({ root: home });
    await registry.create(meta(ID_A));
    expect(fs.readdirSync(root)).toEqual(["home"]);
    expect(fs.readdirSync(home)).toEqual(["workspaces"]);
  });
});
