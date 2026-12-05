import { afterEach, describe, expect, it, vi } from "vitest";
import { DAEMON_PROTOCOL_VERSION, parseAdvertisedProtocol } from "../../../src/mcp/daemon-protocol.js";
import * as fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  startDaemonServer,
  type GraftDaemonServer,
  type StartDaemonServerOptions,
} from "../../../src/mcp/daemon-server.js";
import { nodeGit } from "../../../src/adapters/node-git.js";
import { resolveWorkspaceRequest } from "../../../src/mcp/workspace-router-resolution.js";
import { resolveWarpSidecarLocation } from "../../../src/warp/sidecar.js";
import { buildSessionWarpWriterId } from "../../../src/warp/writer-id.js";
import { cleanupTestRepo, createTestRepo, git } from "../../helpers/git.js";

/** Writer refs held by one writer lane's isolated sidecar for the worktree at `repoDir`. */
async function sidecarWriterRefs(graphRoot: string, repoDir: string, writerId: string): Promise<string[]> {
  const resolved = await resolveWorkspaceRequest(nodeGit, { cwd: repoDir });
  if ("code" in resolved) throw new Error(resolved.message);
  const location = resolveWarpSidecarLocation(graphRoot, { ...resolved, writerId });
  return git(location.repoPath, "for-each-ref --format='%(refname)' refs/warp/graft-ast/writers")
    .split("\n")
    .filter((ref) => ref.length > 0);
}

interface JsonResponse {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
}

interface PausedJsonRequest {
  readonly accepted: Promise<void>;
  readonly response: Promise<JsonResponse>;
  finish(): void;
}

async function requestUnixJson(
  socketPath: string,
  method: "GET" | "POST" | "DELETE",
  requestPath: string,
  body?: unknown,
  headers: http.OutgoingHttpHeaders = {},
): Promise<JsonResponse> {
  return new Promise<JsonResponse>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      socketPath,
      path: requestPath,
      method,
      headers: {
        accept: "application/json, text/event-stream",
        ...(payload !== undefined
          ? {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload),
            }
          : {}),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on("end", () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          text: Buffer.concat(chunks).toString("utf-8"),
        });
      });
    });
    req.once("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function beginPausedInitializeRequest(socketPath: string): PausedJsonRequest {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "vitest", version: "0.0.0" },
    },
  });
  const splitAt = Math.floor(payload.length / 2);
  let resolveAccepted!: () => void;
  let rejectAccepted!: (error: Error) => void;
  const accepted = new Promise<void>((resolve, reject) => {
    resolveAccepted = resolve;
    rejectAccepted = reject;
  });
  let request!: http.ClientRequest;
  let sentBytes = 0;
  let finished = false;
  const response = new Promise<JsonResponse>((resolve, reject) => {
    request = http.request({
      socketPath,
      path: "/mcp",
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        expect: "100-continue",
        connection: "close",
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on("end", () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          text: Buffer.concat(chunks).toString("utf-8"),
        });
      });
    });
    request.once("continue", () => {
      const prefix = payload.slice(0, splitAt);
      request.write(prefix, () => {
        sentBytes = prefix.length;
        resolveAccepted();
      });
    });
    request.once("error", (error) => {
      rejectAccepted(error);
      reject(error);
    });
    request.flushHeaders();
  });

  return {
    accepted,
    response,
    finish(): void {
      if (finished) return;
      finished = true;
      request.end(payload.slice(sentBytes));
    },
  };
}

async function waitForServerToStopAccepting(socketPath: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      await requestUnixJson(socketPath, "GET", "/healthz");
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for daemon HTTP server to stop accepting connections");
}

function parseJson(response: JsonResponse): unknown {
  return JSON.parse(response.text) as unknown;
}

function parseMcpResponse(response: JsonResponse): unknown {
  const trimmed = response.text.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as unknown;
  }
  const payloads = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  if (payloads.length === 0) {
    throw new Error(`Unable to parse MCP response: ${response.text}`);
  }
  return JSON.parse(payloads[payloads.length - 1]!) as unknown;
}

async function initializeSession(socketPath: string): Promise<string> {
  const initialize = await requestUnixJson(socketPath, "POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "vitest", version: "0.0.0" },
    },
  });
  expect(initialize.statusCode).toBe(200);
  const sessionIdHeader = initialize.headers["mcp-session-id"];
  const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
  if (sessionId === undefined) {
    throw new Error("Missing mcp-session-id response header");
  }

  const initialized = await requestUnixJson(socketPath, "POST", "/mcp", {
    jsonrpc: "2.0",
    method: "notifications/initialized",
    params: {},
  }, {
    "mcp-session-id": sessionId,
  });
  expect([200, 202]).toContain(initialized.statusCode);
  return sessionId;
}

async function callTool<T>(
  socketPath: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  id = 2,
): Promise<T> {
  const response = await requestUnixJson(socketPath, "POST", "/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
    },
  }, {
    "mcp-session-id": sessionId,
  });
  expect(response.statusCode).toBe(200);
  const payload = parseMcpResponse(response) as { result: { content: { type: string; text: string }[] } };
  return JSON.parse(payload.result.content[0]!.text) as T;
}

async function deleteSession(socketPath: string, sessionId: string): Promise<void> {
  const response = await requestUnixJson(socketPath, "DELETE", "/mcp", undefined, {
    "mcp-session-id": sessionId,
  });
  expect([200, 202]).toContain(response.statusCode);
}

async function waitFor<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 3_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for expected daemon state");
}

async function startTestDaemonServer(options: StartDaemonServerOptions): Promise<GraftDaemonServer> {
  return startDaemonServer({
    workerPoolSize: 1,
    persistedLocalHistoryGraph: false,
    ...options,
  });
}

describe("mcp: daemon transport and lifecycle", () => {
  const repos: string[] = [];
  const roots: string[] = [];
  const daemons: GraftDaemonServer[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      await daemons.pop()!.close();
    }
    while (roots.length > 0) {
      fs.rmSync(roots.pop()!, { recursive: true, force: true });
    }
    while (repos.length > 0) {
      await cleanupTestRepo(repos.pop()!);
    }
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it("starts on a local socket, reports health, and closes sessions", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
    });
    daemons.push(daemon);

    const initialHealth = await requestUnixJson(socketPath, "GET", "/healthz");
    expect(initialHealth.statusCode).toBe(200);
    expect(parseAdvertisedProtocol(parseJson(initialHealth))).toEqual(DAEMON_PROTOCOL_VERSION);
    const initialStatus = parseJson(initialHealth) as {
      activeSessions: number;
      boundSessions: number;
      unboundSessions: number;
      activeWarpRepos: number;
      activeWarpResidents: number;
      authorizedWorkspaces: number;
      transport: string;
      socketPath: string;
      workers: {
        mode: string;
        totalWorkers: number;
        busyWorkers: number;
      };
    };
    expect(initialStatus.activeSessions).toBe(0);
    expect(initialStatus.boundSessions).toBe(0);
    expect(initialStatus.unboundSessions).toBe(0);
    expect(initialStatus.activeWarpRepos).toBe(0);
    expect(initialStatus.activeWarpResidents).toBe(0);
    expect(initialStatus.authorizedWorkspaces).toBe(0);
    expect(initialStatus.transport).toBe("unix_socket");
    expect(initialStatus.socketPath).toBe(socketPath);
    expect(initialStatus.workers.mode).toBe("child_processes");
    expect(initialStatus.workers.totalWorkers).toBeGreaterThan(0);
    expect(initialStatus.workers.busyWorkers).toBe(0);

    if (process.platform !== "win32") {
      expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    }

    const sessionId = await initializeSession(socketPath);
    const workspaceStatus = await callTool<{ bindState: string }>(socketPath, sessionId, "workspace_status", {});
    expect(workspaceStatus.bindState).toBe("unbound");

    const daemonStatus = await callTool<{ activeSessions: number; unboundSessions: number; workers: { mode: string } }>(
      socketPath,
      sessionId,
      "daemon_status",
      {},
      3,
    );
    expect(daemonStatus.activeSessions).toBe(1);
    expect(daemonStatus.unboundSessions).toBe(1);
    expect(daemonStatus.workers.mode).toBe("child_processes");

    const openHealth = await requestUnixJson(socketPath, "GET", "/healthz");
    expect((parseJson(openHealth) as { activeSessions: number }).activeSessions).toBe(1);

    await deleteSession(socketPath, sessionId);

    const closedHealth = await requestUnixJson(socketPath, "GET", "/healthz");
    expect((parseJson(closedHealth) as { activeSessions: number }).activeSessions).toBe(0);
  });

  it("keeps its default state under the injected environment's GRAFT_ROOT_PATH, not the process's", async () => {
    // Oracle: the documented layout, <graft root>/daemon, with the socket at
    // daemon/mcp.sock outside Windows. The ambient GRAFT_ROOT_PATH is the test
    // setup's root, so a daemon that ignored the injected env would land there.
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const ambientDaemonRoot = path.join(process.env["GRAFT_ROOT_PATH"]!, "daemon");
    const daemon = await startTestDaemonServer({
      env: { ...process.env, GRAFT_ROOT_PATH: rootDir },
    });
    daemons.push(daemon);

    expect(fs.existsSync(path.join(rootDir, "daemon", "sessions"))).toBe(true);
    expect(fs.existsSync(ambientDaemonRoot)).toBe(false);
    if (process.platform !== "win32") {
      expect(daemon.socketPath).toBe(path.join(rootDir, "daemon", "mcp.sock"));
    }
  });

  it("keeps its default WARP graph root under the injected environment's GRAFT_ROOT_PATH, not the process's", {
    timeout: 15_000,
  }, async () => {
    // Oracle: the documented layout, <graft root>/graphs. The ambient
    // GRAFT_ROOT_PATH is the test setup's root, so a daemon that resolved its
    // graph root from process.env would open the sidecar there instead.
    const repoDir = createTestRepo("graft-daemon-env-graph-root-");
    repos.push(repoDir);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const ready = true;\n");
    git(repoDir, "add -A");
    git(repoDir, "commit -m init");
    const rootDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-")));
    roots.push(rootDir);
    const ambientGraphRoot = path.join(process.env["GRAFT_ROOT_PATH"]!, "graphs");
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: path.join(rootDir, "daemon"),
      socketPath,
      persistedLocalHistoryGraph: true,
      env: { ...process.env, GRAFT_ROOT_PATH: rootDir },
    });
    daemons.push(daemon);

    const sessionId = await initializeSession(socketPath);
    expect((await callTool<{ ok: boolean }>(socketPath, sessionId, "workspace_authorize", { cwd: repoDir }, 10)).ok).toBe(true);
    expect((await callTool<{ ok: boolean }>(socketPath, sessionId, "workspace_bind", { cwd: repoDir }, 11)).ok).toBe(true);

    const writerId = buildSessionWarpWriterId(sessionId);
    await expect(sidecarWriterRefs(path.join(rootDir, "graphs"), repoDir, writerId))
      .resolves.toEqual([`refs/warp/graft-ast/writers/${writerId}`]);
    const resolved = await resolveWorkspaceRequest(nodeGit, { cwd: repoDir });
    if ("code" in resolved) throw new Error(resolved.message);
    expect(fs.existsSync(resolveWarpSidecarLocation(ambientGraphRoot, { ...resolved, writerId }).repoPath)).toBe(false);
  });

  it("gives its sessions the daemon's explicit graph root instead of re-deriving a default", async () => {
    // Oracle: a daemon started with every location explicit never needs the
    // Graft root, so an unusable GRAFT_ROOT_PATH in its env must not stop a
    // session from opening. A session that re-derived the default graph root
    // from that env would refuse the relative value.
    const rootDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-")));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
      graphRoot: path.join(rootDir, "graphs"),
      env: { ...process.env, GRAFT_ROOT_PATH: "relative-graft-root" },
    });
    daemons.push(daemon);

    const sessionId = await initializeSession(socketPath);
    expect(sessionId.length).toBeGreaterThan(0);
  });

  it("rejects an initialize request that finishes after shutdown stops session admission", {
    timeout: 15_000,
  }, async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
    });
    daemons.push(daemon);
    const pausedInitialize = beginPausedInitializeRequest(socketPath);

    await pausedInitialize.accepted;
    const shutdown = daemon.close();
    await waitForServerToStopAccepting(socketPath);
    pausedInitialize.finish();
    const response = await pausedInitialize.response;
    await shutdown;
    daemons.pop();

    expect(response.statusCode).toBe(500);
    expect(parseJson(response)).toEqual(expect.objectContaining({
      error: expect.objectContaining({ code: -32000 }),
    }));
    expect(fs.readdirSync(path.join(rootDir, "sessions"))).toEqual([]);
  });

  it("rolls back a session whose MCP transport connection rejects after publication", {
    timeout: 15_000,
  }, async () => {
    const connectionError = new Error("injected MCP transport connection failure");
    let markConnectStarted!: () => void;
    let rejectConnect!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    const connectGate = new Promise<void>((_resolve, reject) => {
      rejectConnect = () => {
        reject(connectionError);
      };
    });
    vi.spyOn(McpServer.prototype, "connect").mockImplementation(async () => {
      markConnectStarted();
      await connectGate;
    });
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
    });
    daemons.push(daemon);
    const initialize = requestUnixJson(socketPath, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "vitest", version: "0.0.0" },
      },
    });

    try {
      await connectStarted;
      const pendingHealth = parseJson(await requestUnixJson(socketPath, "GET", "/healthz")) as {
        activeSessions: number;
      };
      expect(pendingHealth.activeSessions).toBe(1);
      expect(fs.readdirSync(path.join(rootDir, "sessions"))).toHaveLength(1);
    } finally {
      rejectConnect();
    }

    const response = await initialize;
    const failedHealth = parseJson(await requestUnixJson(socketPath, "GET", "/healthz")) as {
      activeSessions: number;
      activeWarpRepos: number;
      activeWarpResidents: number;
    };

    expect(response.statusCode).toBe(500);
    expect(parseJson(response)).toEqual(expect.objectContaining({
      error: expect.objectContaining({ code: -32603 }),
    }));
    expect(failedHealth.activeSessions).toBe(0);
    expect(failedHealth.activeWarpRepos).toBe(0);
    expect(failedHealth.activeWarpResidents).toBe(0);
    expect(fs.readdirSync(path.join(rootDir, "sessions"))).toEqual([]);
  });

  it("retires only the new session when its initial transport request rejects", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({ graftDir: rootDir, socketPath });
    daemons.push(daemon);
    const existing = await initializeSession(socketPath);
    vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest")
      .mockRejectedValueOnce(new Error("injected initial request failure"));

    const response = await requestUnixJson(socketPath, "POST", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "vitest", version: "0" } },
    });

    expect(parseJson(response)).toMatchObject({ error: { code: -32603 } });
    expect(daemon.getHealthStatus().activeSessions).toBe(1);
    expect(fs.readdirSync(path.join(rootDir, "sessions"))).toEqual([existing]);
    await deleteSession(socketPath, existing);
  });

  it("removes scratch allocation when server construction throws", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({ graftDir: rootDir, socketPath });
    daemons.push(daemon);
    vi.spyOn(McpServer.prototype, "registerTool").mockImplementationOnce(() => {
      throw new Error("injected synchronous server construction failure");
    });
    const closeTransport = vi.spyOn(StreamableHTTPServerTransport.prototype, "close");

    const response = await requestUnixJson(socketPath, "POST", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "vitest", version: "0" } },
    });

    expect(parseJson(response)).toMatchObject({ error: { code: -32603 } });
    expect(daemon.getHealthStatus().activeSessions).toBe(0);
    expect(fs.readdirSync(path.join(rootDir, "sessions"))).toEqual([]);
    expect(closeTransport).toHaveBeenCalledOnce();
  });

  it("reports socket cleanup errors after closing the daemon listener", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({ graftDir: rootDir, socketPath });
    const failure = Object.assign(new Error("injected socket removal failure"), { code: "EACCES" });
    const unlink = fsPromises.unlink;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async (target) => {
      if (target === socketPath) throw failure;
      await unlink(target);
    });

    syncBuiltinESMExports();
    await expect(daemon.close()).rejects.toMatchObject({ errors: [failure] });
    await expect(requestUnixJson(socketPath, "GET", "/healthz")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports signal shutdown failure once with a nonzero exit status", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const previousListeners = new Set(process.listeners("SIGTERM"));
    const daemon = await startTestDaemonServer({ graftDir: rootDir, socketPath });
    const signalHandlers = process.listeners("SIGTERM").filter((handler) => !previousListeners.has(handler));
    expect(signalHandlers).toHaveLength(1);
    const failure = Object.assign(new Error("injected shutdown failure"), { code: "EIO" });
    vi.spyOn(fsPromises, "unlink").mockRejectedValueOnce(failure);
    syncBuiltinESMExports();
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = 0;
      signalHandlers[0]!("SIGTERM");
      await expect(daemon.close()).rejects.toMatchObject({ errors: [failure] });
      expect(process.exitCode).toBe(1);
      expect(report.mock.calls).toEqual([[{
        code: "DAEMON_SIGNAL_SHUTDOWN_FAILED",
        error: expect.objectContaining({ errors: [failure] }),
      }]]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("opens persisted daemon graphs on each transport session's logical writer lane", async () => {
    const repoDir = createTestRepo("graft-daemon-writer-lanes-");
    repos.push(repoDir);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const ready = true;\n");
    git(repoDir, "add -A");
    git(repoDir, "commit -m init");

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const graphRoot = path.join(fs.realpathSync.native(rootDir), "graphs");
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
      persistedLocalHistoryGraph: true,
      graphRoot,
    });
    daemons.push(daemon);

    const sessionA = await initializeSession(socketPath);
    const sessionB = await initializeSession(socketPath);
    const authorization = await callTool<{ ok: boolean }>(
      socketPath,
      sessionA,
      "workspace_authorize",
      { cwd: repoDir },
      10,
    );
    expect(authorization.ok).toBe(true);
    expect((await callTool<{ ok: boolean }>(
      socketPath,
      sessionA,
      "workspace_bind",
      { cwd: repoDir },
      11,
    )).ok).toBe(true);
    expect((await callTool<{ ok: boolean }>(
      socketPath,
      sessionB,
      "workspace_bind",
      { cwd: repoDir },
      12,
    )).ok).toBe(true);

    const writerA = buildSessionWarpWriterId(sessionA);
    const writerB = buildSessionWarpWriterId(sessionB);
    await expect(sidecarWriterRefs(graphRoot, repoDir, writerA))
      .resolves.toEqual([`refs/warp/graft-ast/writers/${writerA}`]);
    await expect(sidecarWriterRefs(graphRoot, repoDir, writerB))
      .resolves.toEqual([`refs/warp/graft-ast/writers/${writerB}`]);
    expect(git(repoDir, "for-each-ref --format='%(refname)' refs/warp")).toBe("");
    const residentHealth = parseJson(await requestUnixJson(socketPath, "GET", "/healthz")) as {
      activeWarpRepos: number;
      activeWarpResidents: number;
    };
    expect(residentHealth.activeWarpRepos).toBe(1);
    expect(residentHealth.activeWarpResidents).toBe(2);
  });

  it("retires a session while its idle graph remains bounded and evictable", {
    timeout: 15_000,
  }, async () => {
    const repoDir = createTestRepo("graft-daemon-release-warp-");
    repos.push(repoDir);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const ready = true;\n");
    git(repoDir, "add -A");
    git(repoDir, "commit -m init");

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const graphRoot = path.join(fs.realpathSync.native(rootDir), "graphs");
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
      persistedLocalHistoryGraph: true,
      graphRoot,
      env: { GRAFT_WARP_MAX_RESIDENTS: "1" },
    });
    daemons.push(daemon);

    const sessionId = await initializeSession(socketPath);
    expect((await callTool<{ ok: boolean }>(
      socketPath,
      sessionId,
      "workspace_authorize",
      { cwd: repoDir },
      20,
    )).ok).toBe(true);
    expect((await callTool<{ ok: boolean }>(
      socketPath,
      sessionId,
      "workspace_bind",
      { cwd: repoDir },
      21,
    )).ok).toBe(true);
    expect((parseJson(await requestUnixJson(socketPath, "GET", "/healthz")) as {
      activeWarpRepos: number;
      activeWarpResidents: number;
    }).activeWarpRepos).toBe(1);
    expect((parseJson(await requestUnixJson(socketPath, "GET", "/healthz")) as {
      activeWarpResidents: number;
    }).activeWarpResidents).toBe(1);

    await deleteSession(socketPath, sessionId);

    const closedHealth = await waitFor(
      () => requestUnixJson(socketPath, "GET", "/healthz"),
      (response) => (parseJson(response) as { activeSessions: number }).activeSessions === 0,
    );
    expect(parseJson(closedHealth)).toEqual(expect.objectContaining({
      activeSessions: 0,
      activeWarpRepos: 1,
      activeWarpResidents: 1,
    }));
    const replacement = await initializeSession(socketPath);
    expect((await callTool<{ ok: boolean }>(
      socketPath, replacement, "workspace_bind", { cwd: repoDir }, 22,
    )).ok).toBe(true);
    expect(parseJson(await requestUnixJson(socketPath, "GET", "/healthz"))).toEqual(expect.objectContaining({
      activeSessions: 1,
      activeWarpResidents: 1,
    }));
    const replacementWriter = buildSessionWarpWriterId(replacement);
    await expect(sidecarWriterRefs(graphRoot, repoDir, replacementWriter))
      .resolves.toEqual([`refs/warp/graft-ast/writers/${replacementWriter}`]);
    expect(git(repoDir, "for-each-ref --format='%(refname)' refs/warp")).toBe("");
  });

  it("preserves safe_read cache behavior across off-process daemon execution", async () => {
    const repoDir = createTestRepo("graft-daemon-safe-read-");
    repos.push(repoDir);
    fs.writeFileSync(path.join(repoDir, "app.ts"), [
      "export function greet(name: string): string {",
      "  return `hello ${name}`;",
      "}",
      "",
    ].join("\n"));
    git(repoDir, "add -A");
    git(repoDir, "commit -m init");

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
    });
    daemons.push(daemon);

    const sessionId = await initializeSession(socketPath);
    const authorization = await callTool<{ ok: boolean }>(
      socketPath,
      sessionId,
      "workspace_authorize",
      { cwd: repoDir },
      30,
    );
    expect(authorization.ok).toBe(true);
    const bind = await callTool<{ ok: boolean }>(
      socketPath,
      sessionId,
      "workspace_bind",
      { cwd: repoDir },
      31,
    );
    expect(bind.ok).toBe(true);

    const firstRead = await callTool<{ projection: string }>(
      socketPath,
      sessionId,
      "safe_read",
      { path: "app.ts" },
      32,
    );
    expect(firstRead.projection).toBe("content");

    const secondRead = await callTool<{ projection: string; reason: string }>(
      socketPath,
      sessionId,
      "safe_read",
      { path: "app.ts" },
      33,
    );
    expect(secondRead.projection).toBe("cache_hit");
    expect(secondRead.reason).toBe("REREAD_UNCHANGED");

    const daemonStatus = await callTool<{ workers: { completedTasks: number; mode: string } }>(
      socketPath,
      sessionId,
      "daemon_status",
      {},
      34,
    );
    expect(daemonStatus.workers.mode).toBe("child_processes");
    expect(daemonStatus.workers.completedTasks).toBeGreaterThanOrEqual(2);
  });

  it("offloads dirty precision lookups through child-process workers", async () => {
    const repoDir = createTestRepo("graft-daemon-precision-live-");
    repos.push(repoDir);
    fs.writeFileSync(path.join(repoDir, "app.ts"), [
      "export function greet(name: string): string {",
      "  return `hello ${name}`;",
      "}",
      "",
    ].join("\n"));
    git(repoDir, "add -A");
    git(repoDir, "commit -m init");
    fs.writeFileSync(path.join(repoDir, "app.ts"), [
      "export function greet(name: string): string {",
      "  return `hey ${name}`;",
      "}",
      "",
    ].join("\n"));

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");
    const daemon = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
    });
    daemons.push(daemon);

    const sessionId = await initializeSession(socketPath);
    await callTool<{ ok: boolean }>(
      socketPath,
      sessionId,
      "workspace_authorize",
      { cwd: repoDir },
      40,
    );
    await callTool<{ ok: boolean }>(
      socketPath,
      sessionId,
      "workspace_bind",
      { cwd: repoDir },
      41,
    );

    const find = await callTool<{ total: number; source: string; layer: string }>(
      socketPath,
      sessionId,
      "code_find",
      { query: "greet" },
      42,
    );
    expect(find).toMatchObject({
      total: 1,
      source: "live",
      layer: "workspace_overlay",
    });

    const show = await callTool<{ symbol: string; source: string; layer: string; content: string }>(
      socketPath,
      sessionId,
      "code_show",
      { symbol: "greet" },
      43,
    );
    expect(show.symbol).toBe("greet");
    expect(show.source).toBe("live");
    expect(show.layer).toBe("workspace_overlay");
    expect(show.content).toContain("return `hey ${name}`;");

    const daemonStatus = await callTool<{ workers: { completedTasks: number; mode: string } }>(
      socketPath,
      sessionId,
      "daemon_status",
      {},
      44,
    );
    expect(daemonStatus.workers.mode).toBe("child_processes");
    expect(daemonStatus.workers.completedTasks).toBeGreaterThanOrEqual(2);
  });

  it("persists repo-scoped monitor lifecycle across daemon restart", { timeout: 10_000 }, async () => {
    const repoDir = createTestRepo("graft-daemon-monitor-");
    repos.push(repoDir);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const ready = true;\n");
    git(repoDir, "add -A");
    git(repoDir, "commit -m init");

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-daemon-root-"));
    roots.push(rootDir);
    const socketPath = path.join(rootDir, "daemon.sock");

    const daemonA = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
    });
    daemons.push(daemonA);

    const sessionA = await initializeSession(socketPath);
    await callTool(socketPath, sessionA, "workspace_authorize", { cwd: repoDir }, 20);
    const started = await callTool<{ ok: boolean; status: { repoId: string } }>(
      socketPath,
      sessionA,
      "monitor_start",
      { cwd: repoDir, pollIntervalMs: 60_000 },
      21,
    );
    expect(started.ok).toBe(true);

    const runningHealth = await waitFor(
      async () => parseJson(await requestUnixJson(socketPath, "GET", "/healthz")) as {
        totalMonitors: number;
        runningMonitors: number;
        workers: { mode: string };
      },
      (status) => status.totalMonitors === 1 && status.runningMonitors === 1,
    );
    expect(runningHealth).toMatchObject({
      totalMonitors: 1,
      runningMonitors: 1,
    });
    expect(runningHealth.workers.mode).toBe("child_processes");

    await daemonA.close();
    daemons.pop();

    const daemonB = await startTestDaemonServer({
      graftDir: rootDir,
      socketPath,
    });
    daemons.push(daemonB);

    const sessionB = await initializeSession(socketPath);
    const restartedMonitors = await waitFor(
      async () => callTool<{ monitors: { repoId: string; lifecycleState: string }[] }>(
        socketPath,
        sessionB,
        "daemon_monitors",
        {},
        22,
      ),
      (status) => status.monitors.length === 1,
    );
    expect(restartedMonitors.monitors).toEqual([
      expect.objectContaining({
        repoId: started.status.repoId,
        lifecycleState: "running",
      }),
    ]);

    const restartedStatus = await callTool<{ totalMonitors: number; runningMonitors: number }>(
      socketPath,
      sessionB,
      "daemon_status",
      {},
      23,
    );
    expect(restartedStatus).toMatchObject({
      totalMonitors: 1,
      runningMonitors: 1,
    });

    const restartedHealth = parseJson(await requestUnixJson(socketPath, "GET", "/healthz")) as {
      workers: { mode: string; completedTasks: number };
    };
    expect(restartedHealth.workers.mode).toBe("child_processes");
    expect(restartedHealth.workers.completedTasks).toBe(0);

    const stopped = await callTool<{ ok: boolean; status: { lifecycleState: string } }>(
      socketPath,
      sessionB,
      "monitor_stop",
      { cwd: repoDir },
      24,
    );
    expect(stopped.ok).toBe(true);
    expect(stopped.status.lifecycleState).toBe("stopped");
  });
});
