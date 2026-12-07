import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../../src/cli/main.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { openManagedStore } from "../../../src/mcp/store-migration.js";
import { STORE_MIGRATIONS } from "../../../src/mcp/store-migrations.js";
import { createBufferWriter } from "../../helpers/init.js";

describe("cli: doctor store", () => {
  let root: string;
  let home: string;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-doctor-store-")));
    home = path.join(root, "home");
  });
  afterEach(() => {
    process.exitCode = previousExitCode;
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(args: readonly string[], extra: { cwd?: string } = {}) {
    const stdout = createBufferWriter();
    const stderr = createBufferWriter();
    // cwd is a plain temp dir (not a git repo): the command must not need one.
    await runCli({ cwd: extra.cwd ?? root, args, stdout, stderr, storeRoot: home });
    return { stdout: stdout.text(), stderr: stderr.text(), exitCode: process.exitCode };
  }

  it("reports an uninitialized store as success and creates nothing", async () => {
    const result = await run(["doctor", "store", "--json"]);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "uninitialized", findings: [] });
    expect(result.exitCode).toBeUndefined();
    expect(fs.existsSync(home)).toBe(false);
  });

  it("reports a healthy store in text and JSON with exit code 0", async () => {
    await openManagedStore({ store: createRecordStore({ root: home }), steps: STORE_MIGRATIONS, identityVersion: 1 });
    const json = await run(["doctor", "store", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ status: "healthy", version: { posture: "ok", relation: "current" } });
    const text = await run(["doctor", "store"]);
    expect(text.stdout).toContain("status: healthy");
    expect(text.exitCode).toBeUndefined();
  });

  it("exits 1 and lists findings when the store is unsafe", async () => {
    await openManagedStore({ store: createRecordStore({ root: home }), steps: STORE_MIGRATIONS, identityVersion: 1 });
    fs.writeFileSync(path.join(home, "store", "version.json"), "garbage", { mode: 0o600 });
    const result = await run(["doctor", "store"]);
    expect(result.stdout).toContain("status: unsafe");
    expect(result.stdout).toContain("VERSION_MALFORMED");
    expect(result.exitCode).toBe(1);
    // The corrupt marker was inspected, not quarantined.
    expect(fs.readFileSync(path.join(home, "store", "version.json"), "utf8")).toBe("garbage");
  });

  it("rejects unknown arguments without inspecting", async () => {
    const result = await run(["doctor", "store", "--repair"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--repair");
  });
});
