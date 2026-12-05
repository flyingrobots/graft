import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DAEMON_PROTOCOL_VERSION } from "../../../src/mcp/daemon-protocol.js";
import { ensureDaemonReady, probeDaemonProtocol } from "../../../src/mcp/daemon-stdio-bridge.js";

describe("mcp: daemon stdio bridge", () => {
  it("returns immediately when the daemon is already healthy", async () => {
    let spawns = 0;
    const socketPath = path.join(os.tmpdir(), "graft-daemon-ready.sock");

    const resolved = await ensureDaemonReady({
      socketPath,
      healthCheck: () => Promise.resolve(true),
      probeProtocol: () => Promise.resolve({ status: "answered", protocol: { ...DAEMON_PROTOCOL_VERSION } }),
      spawnDaemon: () => {
        spawns += 1;
        return undefined;
      },
    });

    expect(resolved).toBe(path.resolve(socketPath));
    expect(spawns).toBe(0);
  });

  it("spawns and waits for daemon readiness when missing", async () => {
    let healthy = false;
    let spawns = 0;

    const resolved = await ensureDaemonReady({
      socketPath: path.join(os.tmpdir(), "graft-daemon-autostart.sock"),
      pollIntervalMs: 1,
      timeoutMs: 200,
      healthCheck: () => Promise.resolve(healthy),
      probeProtocol: () => Promise.resolve({ status: "answered", protocol: { ...DAEMON_PROTOCOL_VERSION } }),
      spawnDaemon: () => {
        spawns += 1;
        setTimeout(() => {
          healthy = true;
        }, 5);
        return undefined;
      },
    });

    expect(resolved).toBe(path.resolve(path.join(os.tmpdir(), "graft-daemon-autostart.sock")));
    expect(spawns).toBe(1);
  });

  it("fails clearly when the daemon is missing and auto-start is disabled", async () => {
    await expect(ensureDaemonReady({
      socketPath: path.join(os.tmpdir(), "graft-daemon-missing.sock"),
      spawnIfMissing: false,
      healthCheck: () => Promise.resolve(false),
    })).rejects.toThrow("No graft daemon is listening");
  });
  it("keeps polling when the protocol probe fails after a healthy check, then accepts the compatible daemon", async () => {
    let probes = 0;
    const socketPath = path.join(os.tmpdir(), "graft-daemon-slow-probe.sock");

    const resolved = await ensureDaemonReady({
      socketPath,
      pollIntervalMs: 1,
      timeoutMs: 500,
      healthCheck: () => Promise.resolve(true),
      probeProtocol: () => {
        probes += 1;
        return Promise.resolve(probes < 3
          ? { status: "failed", detail: "timed out" }
          : { status: "answered", protocol: { ...DAEMON_PROTOCOL_VERSION } });
      },
    });

    expect(resolved).toBe(path.resolve(socketPath));
    expect(probes).toBe(3);
  });

  it("reports a probe-failed error, not an incompatibility, when the probe never answers before the deadline", async () => {
    const error: unknown = await ensureDaemonReady({
      socketPath: path.join(os.tmpdir(), "graft-daemon-dead-probe.sock"),
      pollIntervalMs: 1,
      timeoutMs: 30,
      healthCheck: () => Promise.resolve(true),
      probeProtocol: () => Promise.resolve({ status: "failed", detail: "timed out" }),
    }).then(() => undefined, (caught: unknown) => caught);

    expect((error as { code?: string }).code).toBe("DAEMON_PROTOCOL_PROBE_FAILED");
  });
  it("gives up at once when the probe finds nothing listening instead of polling to the deadline", async () => {
    const started = Date.now();
    const error: unknown = await ensureDaemonReady({
      socketPath: path.join(os.tmpdir(), "graft-daemon-gone.sock"),
      pollIntervalMs: 1,
      timeoutMs: 5_000,
      healthCheck: () => Promise.resolve(true),
      probeProtocol: () => Promise.resolve({ status: "failed", detail: "connect ECONNREFUSED", retryable: false }),
    }).then(() => undefined, (caught: unknown) => caught);

    expect((error as { code?: string }).code).toBe("DAEMON_PROTOCOL_PROBE_FAILED");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("marks a probe of a missing socket as not retryable", async () => {
    const result = await probeDaemonProtocol(path.join(os.tmpdir(), "graft-daemon-never-existed.sock"));
    expect(result).toMatchObject({ status: "failed", retryable: false });
  });
});
