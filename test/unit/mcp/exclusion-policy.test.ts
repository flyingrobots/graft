import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import {
  ALLOWED_WHILE_EXCLUDED,
  BLOCKED_WHILE_EXCLUDED,
  createExclusionPolicy,
} from "../../../src/mcp/exclusion-policy.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

describe("exclusion matching and precedence", () => {
  let tmp: string;
  let home: string;
  const ws = generateTypedId("workspace");
  const other = generateTypedId("workspace");

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-excl-")));
    home = path.join(tmp, "home");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const repos = () => createRecordRepositories(createRecordStore({ root: home }));
  const policy = () => createExclusionPolicy(repos());

  it("allows everything for a workspace that is not excluded", async () => {
    const p = policy();
    for (const operation of [...ALLOWED_WHILE_EXCLUDED, ...BLOCKED_WHILE_EXCLUDED]) {
      expect(await p.decide({ workspaceId: ws }, operation)).toEqual({ allowed: true });
    }
    expect(await p.status({ workspaceId: ws })).toBe("allowed");
  });

  it("blocks exactly the durable-serving operations and allows the control plane while excluded", async () => {
    await repos().exclusions.exclude(ws);
    const p = policy();
    // The contract table, spelled out so the exported lists cannot drift unnoticed.
    const blocked = ["cache-read", "historical-query", "durable-write", "background-maintenance", "automatic-prune"] as const;
    const allowed = ["ephemeral-read", "status", "plan", "explicit-deletion"] as const;
    expect([...BLOCKED_WHILE_EXCLUDED].sort()).toEqual([...blocked].sort());
    expect([...ALLOWED_WHILE_EXCLUDED].sort()).toEqual([...allowed].sort());
    for (const operation of blocked) {
      expect(await p.decide({ workspaceId: ws }, operation)).toEqual({ allowed: false, code: "WORKSPACE_EXCLUDED" });
    }
    for (const operation of allowed) {
      expect(await p.decide({ workspaceId: ws }, operation)).toEqual({ allowed: true });
    }
    expect(await p.status({ workspaceId: ws })).toBe("excluded");
  });

  it("applies to descendant views and bindings and never to another workspace", async () => {
    await repos().exclusions.exclude(ws);
    const p = policy();
    const view = { workspaceId: ws, viewId: generateTypedId("view") };
    const binding = { workspaceId: ws, historyBindingId: generateTypedId("historyBinding") };
    expect(await p.decide(view, "cache-read")).toEqual({ allowed: false, code: "WORKSPACE_EXCLUDED" });
    expect(await p.decide(binding, "background-maintenance")).toEqual({ allowed: false, code: "WORKSPACE_EXCLUDED" });
    expect(await p.decide({ workspaceId: other }, "cache-read")).toEqual({ allowed: true });
  });

  it("restores serving on include and reproduces the decision after a restart", async () => {
    await repos().exclusions.exclude(ws);
    expect(await policy().decide({ workspaceId: ws }, "cache-read")).toMatchObject({ allowed: false });
    await repos().exclusions.include(ws);
    expect(await policy().decide({ workspaceId: ws }, "cache-read")).toEqual({ allowed: true });
  });

  it("fails closed on a quarantined registry for blocked operations only", async () => {
    await repos().exclusions.exclude(ws);
    fs.writeFileSync(path.join(home, "exclusions", "workspaces.json"), "{not json");
    const p = policy();
    expect(await p.decide({ workspaceId: ws }, "cache-read")).toEqual({ allowed: false, code: "EXCLUSION_UNREADABLE" });
    expect(await p.decide({ workspaceId: other }, "background-maintenance")).toEqual({ allowed: false, code: "EXCLUSION_UNREADABLE" });
    expect(await p.decide({ workspaceId: ws }, "status")).toEqual({ allowed: true });
    await expect(p.status({ workspaceId: ws })).rejects.toThrow(/quarantined/);
  });

  it("blocks an unknown operation instead of allowing it", async () => {
    const p = policy();
    expect(await p.decide({ workspaceId: ws }, "teleport" as never)).toEqual({ allowed: false, code: "UNKNOWN_OPERATION" });
  });

  it("rejects malformed and inherited target fields", async () => {
    const p = policy();
    await expect(p.decide({ workspaceId: "ws_nope" }, "cache-read")).rejects.toThrow(/workspace/i);
    const inherited = Object.create({ workspaceId: ws }) as { workspaceId: string };
    await expect(p.decide(inherited, "cache-read")).rejects.toThrow(/workspace/i);
    await expect(p.decide({ workspaceId: ws, viewId: 7 as never }, "cache-read")).rejects.toThrow(/view/i);
  });

  it("returns fresh closed-shape decisions and reads the target once", async () => {
    await repos().exclusions.exclude(ws);
    const p = policy();
    let reads = 0;
    const target = {
      get workspaceId() { reads += 1; return ws; },
    };
    const a = await p.decide(target, "cache-read");
    expect(reads).toBe(1);
    expect(Object.keys(a).sort()).toEqual(["allowed", "code"]);
    expect(await p.decide({ workspaceId: ws }, "cache-read")).not.toBe(a);
  });
});
