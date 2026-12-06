import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { ExclusionRegistryQuarantinedError, createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { RecordGenerationConflictError, createRecordStore } from "../../../src/mcp/record-store.js";

describe("record repositories", () => {
  let root: string;
  let storeRoot: string;
  const ws = generateTypedId("workspace");
  const view = generateTypedId("view");
  const hb = generateTypedId("historyBinding");
  const op = generateTypedId("operationPlan");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-rr-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = () => createRecordRepositories(createRecordStore({ root: storeRoot }));

  function listAll(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
      .filter((n) => !n.includes(".lock"))
      .sort();
  }

  it("creates then reopens each record kind from a fresh instance at the contract path", async () => {
    const first = open();
    await first.views.create({ workspaceId: ws, viewId: view }, { workspaceId: ws, viewId: view, label: "a" });
    await first.historyBindings.create({ workspaceId: ws, historyBindingId: hb }, { workspaceId: ws, historyBindingId: hb });
    await first.observations.create({ workspaceId: ws, observationId: "obs_one" }, { workspaceId: ws, observationId: "obs_one" });
    await first.operations.create({ operationId: op }, { operationId: op, state: "planned" });
    await first.receipts.create({ receiptId: "cr_789" }, { receiptId: "cr_789" });
    await first.exclusions.exclude(ws);

    expect(listAll(storeRoot)).toEqual([
      "consent/cr_789.json",
      "exclusions/workspaces.json",
      `operations/${op}.json`,
      `workspaces/${ws}/history-bindings/${hb}.json`,
      `workspaces/${ws}/observations/obs_one.json`,
      `workspaces/${ws}/views/${view}.json`,
    ]);

    const again = open();
    expect(await again.views.get({ workspaceId: ws, viewId: view })).toEqual({
      status: "ok", generation: 1, data: { workspaceId: ws, viewId: view, label: "a" },
    });
    expect((await again.operations.get({ operationId: op })).status).toBe("ok");
    expect((await again.receipts.get({ receiptId: "cr_789" })).status).toBe("ok");
    expect((await again.historyBindings.get({ workspaceId: ws, historyBindingId: hb })).status).toBe("ok");
    expect((await again.observations.get({ workspaceId: ws, observationId: "obs_one" })).status).toBe("ok");
    expect(await again.exclusions.get()).toEqual({ status: "ok", generation: 1, data: { excludedWorkspaceIds: [ws] } });
  });

  it("refuses malformed or wrong-kind IDs before touching the filesystem", async () => {
    const repos = open();
    await expect(repos.views.get({ workspaceId: "../x", viewId: view })).rejects.toThrow();
    await expect(repos.views.get({ workspaceId: view, viewId: view })).rejects.toThrow();
    await expect(repos.operations.get({ operationId: ws })).rejects.toThrow();
    await expect(repos.receipts.get({ receiptId: "../../etc" })).rejects.toThrow();
    await expect(repos.observations.get({ workspaceId: ws, observationId: "a/b" })).rejects.toThrow();
    await expect(repos.exclusions.exclude("ws_nope")).rejects.toThrow();
    expect(fs.existsSync(storeRoot)).toBe(false);
  });

  it("quarantines a record whose stored identity differs from its path", async () => {
    const repos = open();
    const other = generateTypedId("view");
    await repos.views.create({ workspaceId: ws, viewId: view }, { workspaceId: ws, viewId: view });
    const dir = path.join(storeRoot, "workspaces", ws, "views");
    fs.copyFileSync(path.join(dir, `${view}.json`), path.join(dir, `${other}.json`));

    const result = await repos.views.get({ workspaceId: ws, viewId: other });
    expect(result.status).toBe("quarantined");
    expect((await repos.views.get({ workspaceId: ws, viewId: view })).status).toBe("ok");
  });

  it("refuses to write data whose identity does not match the key", async () => {
    const repos = open();
    await expect(
      repos.views.create({ workspaceId: ws, viewId: view }, { workspaceId: ws, viewId: generateTypedId("view") }),
    ).rejects.toThrow();
    expect(listAll(storeRoot)).toEqual([]);
  });

  it("rejects a second create and any receipt update, leaving the record unchanged", async () => {
    const repos = open();
    const key = { workspaceId: ws, viewId: view };
    await repos.views.create(key, { workspaceId: ws, viewId: view, n: 1 });
    await expect(repos.views.create(key, { workspaceId: ws, viewId: view, n: 2 })).rejects.toBeInstanceOf(
      RecordGenerationConflictError,
    );
    await expect(repos.views.update(key, { workspaceId: ws, viewId: view, n: 3 }, 5)).rejects.toBeInstanceOf(
      RecordGenerationConflictError,
    );
    expect(await repos.views.update(key, { workspaceId: ws, viewId: view, n: 4 }, 1)).toEqual({ generation: 2 });

    await repos.receipts.create({ receiptId: "cr_1" }, { receiptId: "cr_1", v: 1 });
    expect("update" in repos.receipts).toBe(false);
    await expect(repos.receipts.create({ receiptId: "cr_1" }, { receiptId: "cr_1", v: 2 })).rejects.toBeInstanceOf(
      RecordGenerationConflictError,
    );
    expect(await repos.receipts.get({ receiptId: "cr_1" })).toMatchObject({ data: { v: 1 } });
  });

  it("loses no exclusion under concurrent excludes and keeps include/exclude idempotent", async () => {
    const ids = Array.from({ length: 8 }, () => generateTypedId("workspace"));
    await Promise.all(ids.map((id) => open().exclusions.exclude(id)));
    const read = await open().exclusions.get();
    expect(read.status === "ok" ? [...read.data.excludedWorkspaceIds] : []).toEqual([...ids].sort());

    const repos = open();
    await repos.exclusions.exclude(ids[0]!);
    await repos.exclusions.include(ids[0]!);
    await repos.exclusions.include(ids[0]!);
    const after = await repos.exclusions.get();
    expect(after.status === "ok" ? after.data.excludedWorkspaceIds : []).not.toContain(ids[0]);
    expect(after.status === "ok" ? after.data.excludedWorkspaceIds.length : 0).toBe(7);
  });

  it.each(["exclude", "include"] as const)("fails closed on %s when the exclusion registry is corrupt", async (method) => {
    const dir = path.join(storeRoot, "exclusions");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, "workspaces.json"), "{not json", { mode: 0o600 });
    const error = await open().exclusions[method](ws).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ExclusionRegistryQuarantinedError);
    const qPath = (error as ExclusionRegistryQuarantinedError).quarantinePath;
    expect(fs.readFileSync(qPath, "utf8")).toBe("{not json");
    expect(fs.existsSync(path.join(dir, "workspaces.json"))).toBe(false);
    expect(listAll(storeRoot)).toEqual([`exclusions/${path.basename(qPath)}`]);
  });

  it("keeps refusing after get() quarantined the registry, until an operator clears the quarantine", async () => {
    const dir = path.join(storeRoot, "exclusions");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, "workspaces.json"), "{not json", { mode: 0o600 });
    const repos = open();
    const first = await repos.exclusions.get();
    expect(first.status).toBe("quarantined");
    const before = listAll(storeRoot);

    await expect(repos.exclusions.exclude(ws)).rejects.toBeInstanceOf(ExclusionRegistryQuarantinedError);
    await expect(repos.exclusions.include(ws)).rejects.toBeInstanceOf(ExclusionRegistryQuarantinedError);
    await expect(repos.exclusions.get()).rejects.toBeInstanceOf(ExclusionRegistryQuarantinedError);
    await expect(open().exclusions.exclude(ws)).rejects.toBeInstanceOf(ExclusionRegistryQuarantinedError);
    expect(listAll(storeRoot)).toEqual(before);

    for (const f of fs.readdirSync(dir)) if (f.includes(".quarantine.")) fs.rmSync(path.join(dir, f));
    await repos.exclusions.exclude(ws);
    expect((await repos.exclusions.get()).status).toBe("ok");
  });

  it("refuses every concurrent exclude from separate instances over a corrupt registry", async () => {
    const dir = path.join(storeRoot, "exclusions");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, "workspaces.json"), "{not json", { mode: 0o600 });
    const ids = Array.from({ length: 6 }, () => generateTypedId("workspace"));
    const results = await Promise.allSettled(ids.map((id) => open().exclusions.exclude(id)));
    for (const r of results) {
      expect(r.status).toBe("rejected");
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ExclusionRegistryQuarantinedError);
    }
    expect(fs.existsSync(path.join(dir, "workspaces.json"))).toBe(false);
    expect(listAll(storeRoot).every((n) => n.includes(".quarantine."))).toBe(true);
  });

  it("never reads absent from concurrent gets over a corrupt registry", async () => {
    const dir = path.join(storeRoot, "exclusions");
    for (let round = 0; round < 10; round += 1) {
      fs.rmSync(storeRoot, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, "workspaces.json"), "{not json", { mode: 0o600 });
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => open().exclusions.get()));
      for (const r of results) {
        if (r.status === "fulfilled") expect(r.value.status).toBe("quarantined");
        else expect(r.reason).toBeInstanceOf(ExclusionRegistryQuarantinedError);
      }
    }
  });

  it("propagates a non-conflict write failure from an exclusion change", async () => {
    const real = createRecordStore({ root: storeRoot });
    const boom = new Error("disk on fire");
    const repos = createRecordRepositories({ ...real, write: () => Promise.reject(boom) });
    await expect(repos.exclusions.exclude(ws)).rejects.toBe(boom);
  });

  it("writes nothing outside the store root", async () => {
    const repos = open();
    await repos.views.create({ workspaceId: ws, viewId: view }, { workspaceId: ws, viewId: view });
    await repos.exclusions.exclude(ws);
    expect(fs.readdirSync(root)).toEqual(["home"]);
  });
});
