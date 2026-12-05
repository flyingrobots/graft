import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createGraftServer } from "../../../src/mcp/server.js";
import { InlineDaemonWorkerPool } from "../../../src/mcp/daemon-worker-inline-pool.js";
import type { MonitorTickWorkerJob, MonitorTickWorkerResult } from "../../../src/mcp/monitor-tick-job.js";
import { cleanupTestRepo, createCommittedTestRepo, testGitClient } from "../../helpers/git.js";
import { parse } from "../../helpers/mcp.js";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

/** Worker pool whose monitor ticks are held open until released, to widen the race. */
class HeldPool extends InlineDaemonWorkerPool {
  started = 0;
  finished = 0;
  private release: () => void = () => undefined;
  private readonly gate = new Promise<void>((resolve) => { this.release = resolve; });
  private entered: () => void = () => undefined;
  readonly firstEntered = new Promise<void>((resolve) => { this.entered = resolve; });

  open(): void { this.release(); }

  override async runMonitorTick(job: MonitorTickWorkerJob): Promise<MonitorTickWorkerResult> {
    this.started++;
    this.entered();
    await this.gate;
    try {
      return await super.runMonitorTick(job);
    } finally {
      this.finished++;
    }
  }
}

describe("GraftServer.close with a running monitor", () => {
  it("settles in-flight indexing and starts no more ticks", async () => {
    const repoDir = createCommittedTestRepo("graft-bg-index-");
    cleanups.push(async () => { await cleanupTestRepo(repoDir); });
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-mcp-state-"));
    const graphRoot = fs.mkdtempSync(path.join(os.tmpdir(), "graft-mcp-graphs-"));
    cleanups.push(() => {
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(graphRoot, { recursive: true, force: true });
    });
    const pool = new HeldPool();
    const server = createGraftServer({
      mode: "daemon",
      graftDir: stateDir,
      graphRoot,
      git: testGitClient,
      daemonWorkerPool: pool,
    });

    await server.callTool("workspace_authorize", { cwd: repoDir });
    await server.callTool("workspace_bind", { cwd: repoDir });
    // monitor_start awaits its first tick, which the pool holds open.
    const starting = server.callTool("monitor_start", { cwd: repoDir, pollIntervalMs: 20 });
    await pool.firstEntered;

    let closed = false;
    const closing = server.close().then(() => { closed = true; });
    // Yield so a close() that does not wait would have settled by now.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(closed).toBe(false);
    expect(pool.finished).toBe(0);
    pool.open();
    await closing;
    expect(parse(await starting)["ok"]).toBe(true);

    // close() must not resolve while indexing is still in flight...
    expect(pool.finished).toBe(pool.started);
    // ...and must stop the poll loop.
    const startedAtClose = pool.started;
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    expect(pool.started).toBe(startedAtClose);
  });
});
