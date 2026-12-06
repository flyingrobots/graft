import { beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { runHostConformance } from "../../support/echo-host/conformance-suite.js";
import { HOST_CRATE, NATIVE_IDENTITY, buildHost, nativeHost } from "../../support/echo-host/process-host.js";

const BUILD_TIMEOUT_MS = 600_000;

const cargoMissing = spawnSync("cargo", ["--version"], { encoding: "utf8" }).status !== 0;
const requireNative = process.env["GRAFT_REQUIRE_NATIVE_HOST"] === "1";

function defineNativeSuite(): void {
describe("native host build", () => {
  it("a default build carries no test hooks, so no flag can inject faults or identity", () => {
    const binary = buildHost(false);
    for (const flag of [["--identity-binary", "x"], ["--fault-held", "x"], ["--hold-output"], ["--effects-file", "x"]]) {
      const run = spawnSync(binary, flag, { input: "", encoding: "utf8" });
      expect(run.status, flag.join(" ")).not.toBe(0);
    }
    const hello = spawnSync(binary, ["--indexer"], {
      input: `${JSON.stringify({ protocol: "graft-echo-host/1", requestId: 1, kind: "hello", body: { client: "graft" } })}\n`,
      encoding: "utf8",
    });
    expect(hello.status).toBe(0);
    expect(JSON.parse(hello.stdout.trim())).toMatchObject({ stage: "settled", body: NATIVE_IDENTITY });
  }, BUILD_TIMEOUT_MS);

  it("the reader unit tests pass (frame fuzzing, chunking invariance)", () => {
    const run = spawnSync("cargo", ["test", "--quiet", "--locked", "--features", "test-hooks", "--manifest-path", path.join(HOST_CRATE, "Cargo.toml")], {
      encoding: "utf8",
      env: { ...process.env, ...(process.env["CARGO_TARGET_DIR"] === undefined ? {} : { CARGO_TARGET_DIR: process.env["CARGO_TARGET_DIR"] }) },
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
  }, BUILD_TIMEOUT_MS);
});

let binary = "";
beforeAll(() => {
  binary = buildHost(true);
}, BUILD_TIMEOUT_MS);

runHostConformance({
  ...nativeHost(""),
  create: (options) => nativeHost(binary).create(options),
});
}

if (cargoMissing && requireNative) {
  // CI sets GRAFT_REQUIRE_NATIVE_HOST=1: a missing toolchain must fail, never skip.
  describe("native host build", () => {
    it("cargo is available (GRAFT_REQUIRE_NATIVE_HOST=1)", () => {
      throw new Error("GRAFT_REQUIRE_NATIVE_HOST=1 but `cargo` is not on PATH; install a Rust toolchain");
    });
  });
} else if (cargoMissing) {
  // Local run without Rust: skip visibly, with the reason in the suite name.
  describe.skip("native host (skipped: cargo not on PATH; set GRAFT_REQUIRE_NATIVE_HOST=1 to require it)", () => {
    it("is skipped", () => undefined);
  });
} else {
  defineNativeSuite();
}
