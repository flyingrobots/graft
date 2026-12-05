import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DAEMON_PROTOCOL_VERSION,
  DaemonProtocolIncompatibleError,
  assessDaemonProbe,
  assessDaemonProtocol,
  parseAdvertisedProtocol,
} from "../../../src/mcp/daemon-protocol.js";
import { ensureDaemonReady, probeDaemonProtocol } from "../../../src/mcp/daemon-stdio-bridge.js";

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
      probeProtocol: () => Promise.resolve({ status: "answered", protocol: { major: DAEMON_PROTOCOL_VERSION.major + 1, minor: 0 } }),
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
      probeProtocol: () => Promise.resolve({ status: "answered", protocol: undefined }),
    })).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_INCOMPATIBLE" });
  });

  it("ensureDaemonReady accepts a compatible daemon, including one that auto-started", async () => {
    let healthy = false;
    const resolved = await ensureDaemonReady({
      socketPath,
      pollIntervalMs: 1,
      timeoutMs: 200,
      healthCheck: () => Promise.resolve(healthy),
      probeProtocol: () => Promise.resolve({ status: "answered", protocol: { ...DAEMON_PROTOCOL_VERSION } }),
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
      probeProtocol: () => Promise.resolve({ status: "answered", protocol: undefined }),
      spawnDaemon: () => {
        healthy = true;
        return undefined;
      },
    })).rejects.toBeInstanceOf(DaemonProtocolIncompatibleError);
  });

  it("distinguishes a failed probe from a daemon that answers without a protocol", () => {
    expect(assessDaemonProbe({ status: "failed", detail: "boom" }))
      .toMatchObject({ compatible: false, reason: "daemon-probe-failed" });
    expect(assessDaemonProbe({ status: "answered", protocol: undefined }))
      .toMatchObject({ compatible: false, reason: "daemon-missing-protocol" });
  });

  describe("real probe against a local socket", () => {
    async function withServer(
      handler: http.RequestListener,
      run: (sock: string) => Promise<void>,
    ): Promise<void> {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-probe-"));
      const sock = path.join(dir, "p.sock");
      const server = http.createServer(handler);
      await new Promise<void>((resolve) => server.listen(sock, resolve));
      try {
        await run(sock);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    it("reports an advertised protocol", async () => {
      await withServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ protocol: { major: 1, minor: 0 } }));
      }, async (sock) => {
        expect(await probeDaemonProtocol(sock)).toEqual({ status: "answered", protocol: { major: 1, minor: 0 } });
      });
    });

    it("reports an answer without protocol as answered/undefined", async () => {
      await withServer((_req, res) => {
        res.end(JSON.stringify({ ok: true }));
      }, async (sock) => {
        expect(await probeDaemonProtocol(sock)).toEqual({ status: "answered", protocol: undefined });
      });
    });

    it("reports non-OK, invalid JSON, hangs and missing sockets as failed", async () => {
      await withServer((_req, res) => {
        res.statusCode = 500;
        res.end("{}");
      }, async (sock) => {
        expect((await probeDaemonProtocol(sock)).status).toBe("failed");
      });
      await withServer((_req, res) => {
        res.end("not json");
      }, async (sock) => {
        expect((await probeDaemonProtocol(sock)).status).toBe("failed");
      });
      await withServer(() => undefined, async (sock) => {
        expect((await probeDaemonProtocol(sock, 50)).status).toBe("failed");
      });
      expect((await probeDaemonProtocol(path.join(os.tmpdir(), "graft-no-such.sock"))).status).toBe("failed");
    });
  });
});
