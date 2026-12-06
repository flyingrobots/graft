import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../../src/cli/main.js";
import { classifyDaemonProtocolFailure } from "../../../src/cli/daemon-status-protocol.js";
import {
  DaemonProtocolIncompatibleError,
  DaemonProtocolProbeFailedError,
  assessDaemonProbe,
} from "../../../src/mcp/daemon-protocol.js";
import { createBufferWriter } from "../../helpers/init.js";

function incompatible(probe: Parameters<typeof assessDaemonProbe>[0]): DaemonProtocolIncompatibleError {
  const assessment = assessDaemonProbe(probe);
  if (assessment.compatible) throw new Error("expected an incompatible assessment");
  return new DaemonProtocolIncompatibleError("/tmp/d.sock", assessment);
}

describe("cli: daemon status protocol classification", () => {
  const priorExitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = priorExitCode;
  });

  it("classifies a daemon with no advertised protocol as running legacy", () => {
    expect(classifyDaemonProtocolFailure(incompatible({ status: "answered", protocol: undefined })))
      .toMatchObject({ kind: "legacy", running: true, exitCode: 0 });
  });

  it("labels a higher-versioned incompatible daemon newer and a lower one older", () => {
    expect(classifyDaemonProtocolFailure(incompatible({ status: "answered", protocol: { major: 2, minor: 0 } })))
      .toMatchObject({ kind: "incompatible", relation: "newer", running: true, exitCode: 0 });
    expect(classifyDaemonProtocolFailure(incompatible({ status: "answered", protocol: { major: 0, minor: 9 } })))
      .toMatchObject({ kind: "incompatible", relation: "older" });
  });

  it("classifies a failed probe as unknown with a non-zero exit, never as running", () => {
    expect(classifyDaemonProtocolFailure(new DaemonProtocolProbeFailedError("/tmp/d.sock", "timed out")))
      .toMatchObject({ kind: "unknown", running: false, exitCode: 1 });
    expect(classifyDaemonProtocolFailure(incompatible({ status: "failed", detail: "x" })))
      .toMatchObject({ kind: "unknown", running: false, exitCode: 1 });
  });

  it("ignores unrelated errors", () => {
    expect(classifyDaemonProtocolFailure(new Error("boom"))).toBeUndefined();
  });

  it("sets a non-zero exit code and writes nothing to stdout when the health check passes but the probe fails", async () => {
    const stdout = createBufferWriter();
    const stderr = createBufferWriter();
    await runCli({
      cwd: "/tmp/example",
      args: ["daemon", "status", "--socket", "d.sock"],
      stdout,
      stderr,
      readDaemonStatus: () => Promise.reject(new DaemonProtocolProbeFailedError("/tmp/d.sock", "timed out")),
    });
    expect(process.exitCode).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).not.toContain("kill -TERM");
  });
  it("exits non-zero and never reports running when an incompatibility error carries a failed probe", async () => {
    const stdout = createBufferWriter();
    const stderr = createBufferWriter();
    await runCli({
      cwd: "/tmp/example",
      args: ["daemon", "status", "--socket", "d.sock"],
      stdout,
      stderr,
      readDaemonStatus: () => Promise.reject(incompatible({ status: "failed", detail: "HTTP 500" })),
    });
    expect(process.exitCode).toBe(1);
    expect(stdout.text()).toBe("");
  });

  it("exits zero for a legacy daemon", async () => {
    const stdout = createBufferWriter();
    await runCli({
      cwd: "/tmp/example",
      args: ["daemon", "status", "--socket", "d.sock"],
      stdout,
      stderr: createBufferWriter(),
      readDaemonStatus: () => Promise.reject(incompatible({ status: "answered", protocol: undefined })),
    });
    expect(process.exitCode).toBe(priorExitCode);
    expect(stdout.text()).not.toBe("");
  });
});
