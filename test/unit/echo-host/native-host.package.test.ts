import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { buildHost, EXPECTED_PACKAGE } from "../../support/echo-host/process-host.js";
import * as path from "node:path";
import { runBounded } from "../../support/echo-host/bounded.js";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const GENERATED = path.join(root, "native", "graft-echo-host", "src", "generated", "contract.rs");

const BUILD_TIMEOUT_MS = 900_000;
// Enforced subprocess deadline, shorter than the Vitest timeout so expiry is a clear failure.
const REPRODUCE_DEADLINE_MS = 840_000;
const cargoMissing = spawnSync("cargo", ["--version"], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" }).status !== 0;
const helloLine = `${JSON.stringify({ protocol: "graft-echo-host/1", requestId: 1, kind: "hello", body: { client: "graft" } })}\n`;

function hello(binary: string, args: readonly string[] = []): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(binary, [...args], { input: helloLine, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
}

describe.skipIf(cargoMissing)("native host package registration", () => {
  it("two clean generations from the pinned inputs are byte-identical and equal the committed package", async () => {
    const run = await runBounded(path.join(root, "node_modules", ".bin", "tsx"), [path.join(root, "scripts", "generate-echo-host-package.ts"), "--reproduce"], REPRODUCE_DEADLINE_MS);
    expect(run.timedOut, `generator exceeded its ${String(REPRODUCE_DEADLINE_MS)} ms deadline and its process group was killed`).toBe(false);
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout.trim().split("\n").pop() ?? "") as { identical: boolean; matchesCommitted: boolean; artifactHash: string; echoRev: string };
    expect(result.identical).toBe(true);
    expect(result.matchesCommitted).toBe(true);
    expect(EXPECTED_PACKAGE.endsWith(`+${result.artifactHash}`)).toBe(true);
    expect(fs.readFileSync(GENERATED, "utf8")).toContain(result.echoRev);
  }, BUILD_TIMEOUT_MS);

  it("hello reports the registered package identity, and it is the same after a restart", () => {
    const binary = buildHost(false);
    const identities = [1, 2, 3].map(() => {
      const run = hello(binary);
      expect(run.status).toBe(0);
      return (JSON.parse(run.stdout.trim()) as { body: { package: string } }).body.package;
    });
    expect(identities).toEqual([EXPECTED_PACKAGE, EXPECTED_PACKAGE, EXPECTED_PACKAGE]);
  }, BUILD_TIMEOUT_MS);

  it("concurrent hosts register independently and report one identity", async () => {
    const binary = buildHost(false);
    const run = (): Promise<{ status: number | null; stdout: string }> => new Promise((resolve) => {
      const child = spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"] });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.on("close", (status) => { resolve({ status, stdout }); });
      child.stdin.write(helloLine);
      child.stdin.end();
    });
    const runs = await Promise.all(Array.from({ length: 8 }, () => run()));
    for (const r of runs) {
      expect(r.status).toBe(0);
      expect((JSON.parse(r.stdout.trim()) as { body: { package: string } }).body.package).toBe(EXPECTED_PACKAGE);
    }
  }, BUILD_TIMEOUT_MS);

  it("a package that fails verification is refused: the host exits non-zero and emits no frame", () => {
    const binary = buildHost(true);
    expect(hello(binary).status, "the hooks build starts without the fault").toBe(0);
    const run = hello(binary, ["--fault-corrupt-package"]);
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).not.toContain("SECRET");
  }, BUILD_TIMEOUT_MS);

  it("a default build has no flag that corrupts the package", () => {
    const binary = buildHost(false);
    const run = hello(binary, ["--fault-corrupt-package"]);
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
  }, BUILD_TIMEOUT_MS);
});
