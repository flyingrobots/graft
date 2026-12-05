import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DAEMON_PROTOCOL_VERSION,
  DaemonProtocolIncompatibleError,
  assessDaemonProtocol,
  parseAdvertisedProtocol,
} from "../../../src/mcp/daemon-protocol.js";
import { ensureDaemonReady } from "../../../src/mcp/daemon-stdio-bridge.js";

const client = { major: 2, minor: 3 };

describe("mcp: daemon protocol negotiation", () => {
  it("accepts equal and newer-minor daemons of the same major", () => {
    expect(assessDaemonProtocol({ major: 2, minor: 3 }, client).compatible).toBe(true);
    expect(assessDaemonProtocol({ major: 2, minor: 9 }, client).compatible).toBe(true);
  });

  it("rejects a different major in either direction", () => {
    for (const major of [1, 3]) {
      const result = assessDaemonProtocol({ major, minor: 3 }, client);
      expect(result).toMatchObject({ compatible: false, reason: "major-mismatch" });
    }
  });

  it("rejects a daemon whose minor is older than the client requires", () => {
    expect(assessDaemonProtocol({ major: 2, minor: 2 }, client))
      .toMatchObject({ compatible: false, reason: "daemon-minor-too-old" });
  });

  it("treats a daemon with no advertisement as incompatible", () => {
    expect(assessDaemonProtocol(undefined, client))
      .toMatchObject({ compatible: false, reason: "daemon-missing-protocol" });
  });

  it("parses only well-formed advertisements", () => {
    expect(parseAdvertisedProtocol({ protocol: { major: 1, minor: 0 } })).toEqual({ major: 1, minor: 0 });
    expect(parseAdvertisedProtocol({})).toBeUndefined();
    expect(parseAdvertisedProtocol({ protocol: { major: "1", minor: 0 } })).toBeUndefined();
    expect(parseAdvertisedProtocol(null)).toBeUndefined();
  });

  const socketPath = path.join(os.tmpdir(), "graft-daemon-protocol.sock");

  it("ensureDaemonReady refuses an incompatible daemon without spawning", async () => {
    let spawns = 0;
    await expect(ensureDaemonReady({
      socketPath,
      healthCheck: () => Promise.resolve(true),
      probeProtocol: () => Promise.resolve({ major: DAEMON_PROTOCOL_VERSION.major + 1, minor: 0 }),
      spawnDaemon: () => {
        spawns += 1;
        return undefined;
      },
    })).rejects.toBeInstanceOf(DaemonProtocolIncompatibleError);
    expect(spawns).toBe(0);
  });

  it("ensureDaemonReady refuses a legacy daemon that advertises nothing", async () => {
    await expect(ensureDaemonReady({
      socketPath,
      healthCheck: () => Promise.resolve(true),
      probeProtocol: () => Promise.resolve(undefined),
    })).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_INCOMPATIBLE" });
  });

  it("ensureDaemonReady accepts a compatible daemon, including one that auto-started", async () => {
    let healthy = false;
    const resolved = await ensureDaemonReady({
      socketPath,
      pollIntervalMs: 1,
      timeoutMs: 200,
      healthCheck: () => Promise.resolve(healthy),
      probeProtocol: () => Promise.resolve({ ...DAEMON_PROTOCOL_VERSION }),
      spawnDaemon: () => {
        healthy = true;
        return undefined;
      },
    });
    expect(resolved).toBe(path.resolve(socketPath));
  });

  it("ensureDaemonReady rejects an auto-started daemon that turns out incompatible", async () => {
    let healthy = false;
    await expect(ensureDaemonReady({
      socketPath,
      pollIntervalMs: 1,
      timeoutMs: 200,
      healthCheck: () => Promise.resolve(healthy),
      probeProtocol: () => Promise.resolve(undefined),
      spawnDaemon: () => {
        healthy = true;
        return undefined;
      },
    })).rejects.toBeInstanceOf(DaemonProtocolIncompatibleError);
  });
});
