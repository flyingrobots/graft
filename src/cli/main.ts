import {
  CAPABILITY_REGISTRY,
  cliCommandKey,
  cliCommandPath,
} from "../contracts/capabilities.js";
import {
  cliCommandMcpTool,
} from "../contracts/output-schemas.js";
import { ensureGitVersionSupportsGraft } from "../git/version-guard.js";
import { DAEMON_PROTOCOL_VERSION } from "../mcp/daemon-protocol.js";
import { startDaemonServer, type GraftDaemonServer } from "../mcp/daemon-server.js";
import { startDaemonBackedStdioBridge, type StartDaemonBackedStdioBridgeOptions } from "../mcp/daemon-stdio-bridge.js";
import { startStdioServer } from "../mcp/stdio-server.js";
import {
  parseCommand,
  parseDaemonCommand,
  parseGlobalOptions,
  parseServeCommand,
} from "./command-parser.js";
import { describeCliFailure, writeCliError } from "./cli-error.js";
import { classifyDaemonProtocolFailure, renderDaemonProtocolStatus } from "./daemon-status-protocol.js";
import { readDaemonStatusSnapshot, type ReadDaemonStatusOptions } from "./daemon-status.js";
import { buildDaemonStatusModel, type DaemonStatusReadSnapshot } from "./daemon-status-model.js";
import { renderDaemonStatus } from "./daemon-status-render.js";
import { runGitGraftEnhance, type GitGraftEnhancePeerInvoker } from "./git-graft-enhance.js";
import { runIndex } from "./index-cmd.js";
import { runInit } from "./init.js";
import { runLocalHistoryDag } from "./local-history-dag.js";
import { runMigrateLocalHistory } from "./migrate-local-history.js";
import { emitPeerCommand, invokePeerCommand, writeLine, type Writer } from "./peer-command.js";
import { runStoreDoctor } from "./store-doctor.js";
import { runReviewCooldown } from "./review-cooldown.js";
import { GRAFT_VERSION } from "../version.js";
import { inspectLocalDaemon, type InspectDaemonOptions } from "../adapters/local-daemon-inspection-client.js";
import type { InspectionResult } from "../contracts/daemon-inspection.js";
import { parseDaemonInspect } from "./daemon-inspect.js";
import { renderDaemonInspection } from "./daemon-inspect-render.js";

export { resolveEntrypointArgs } from "./command-parser.js";

export interface RunCliOptions {
  cwd?: string | undefined;
  graphRoot?: string | undefined;
  /** Managed store root for `doctor store`; defaults to the per-user Graft root. */
  storeRoot?: string | undefined;
  args?: readonly string[] | undefined;
  stdout?: Writer | undefined;
  stderr?: Writer | undefined;
  startServer?: ((cwd: string) => Promise<void>) | undefined;
  startDaemonBridge?: ((options: StartDaemonBackedStdioBridgeOptions) => Promise<void>) | undefined;
  startDaemon?: ((options: { socketPath?: string | undefined }) => Promise<GraftDaemonServer>) | undefined;
  readDaemonStatus?: ((options: ReadDaemonStatusOptions) => Promise<DaemonStatusReadSnapshot>) | undefined;
  inspectDaemon?: ((options: InspectDaemonOptions) => Promise<InspectionResult>) | undefined;
  invokeGitGraftEnhancePeer?: GitGraftEnhancePeerInvoker | undefined;
  ensureGitVersion?: (() => Promise<void>) | undefined;
  exit?: ((code?: number) => never) | undefined;
}

function renderHelp(writer: Writer): void {
  writeLine(writer, `graft ${GRAFT_VERSION} CLI`);
  writeLine(writer);
  writeLine(writer, "No args prints help.");
  writeLine(writer);
  writeLine(writer, "Global options:");
  writeLine(writer, "  --cwd <path>    Run a command against another repo root");
  writeLine(writer, "  -V, --version   Print the graft CLI version");
  writeLine(writer, "  help            Show this help");
  writeLine(writer, "  serve           Start the repo-local MCP stdio server");
  writeLine(writer, "  serve --runtime daemon");
  writeLine(writer, "                  Start stdio bridge to the local graft daemon");
  writeLine(writer, "  daemon          Start the local MCP daemon");
  writeLine(writer, "  daemon status   Show read-only daemon status");
  writeLine(writer, "  daemon inspect  Capture bounded read-only daemon relationships (--json; --session/--workspace/--repo <id>)");
  writeLine(writer, "  protocol-version  Print the client and daemon protocol versions as JSON");
  writeLine(writer, "  doctor store    Check managed store integrity without changing it (--json)");
  writeLine(writer, "  review          Show a structural review summary for a ref range");
  writeLine(writer);

  const grouped = new Map<string, { path: readonly string[]; description: string }[]>();
  for (const capability of CAPABILITY_REGISTRY) {
    if (capability.cliPath === undefined) continue;
    const section = capability.cliPath.length > 1 ? capability.cliPath[0] : "project";
    const bucket = grouped.get(section) ?? [];
    bucket.push({ path: capability.cliPath, description: capability.description });
    grouped.set(section, bucket);
  }

  for (const section of ["project", "migrate", "read", "struct", "symbol", "review", "diag"]) {
    const entries = grouped.get(section);
    if (entries === undefined) continue;
    writeLine(writer, `${section}:`);
    for (const entry of entries) {
      writeLine(writer, `  ${entry.path.join(" ")}    ${entry.description}`);
    }
    writeLine(writer);
  }
}

function renderVersion(writer: Writer): void {
  writeLine(writer, `graft ${GRAFT_VERSION}`);
}

export async function runCli(options: RunCliOptions = {}): Promise<void> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const baseCwd = options.cwd ?? process.cwd();
  let cwd: string;
  let argv: string[];
  try {
    ({ cwd, argv } = parseGlobalOptions(baseCwd, options.args ?? process.argv.slice(2)));
  } catch (err: unknown) {
    process.exitCode = 1;
    writeCliError(stderr, err instanceof Error ? err.message : String(err), {
      usage: "graft [--cwd <path>] <command> ...",
      nextSteps: ["Run `graft help` to see the grouped command surface."],
    });
    return;
  }

  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help") {
    renderHelp(stdout);
    return;
  }

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-V")) {
    renderVersion(stdout);
    return;
  }

  // Inspection is independent of local Git, repo discovery and daemon startup.
  if (argv[0] === "daemon" && argv[1] === "inspect") {
    const json = argv.includes("--json");
    let result: InspectionResult;
    try {
      const parsed = parseDaemonInspect(cwd, argv.slice(2));
      result = await (options.inspectDaemon ?? inspectLocalDaemon)(parsed);
    } catch {
      result = { status: "observation_failed", clientVersion: GRAFT_VERSION, reason: "INVALID_INSPECTION_ARGUMENTS" };
    }
    writeLine(stdout, json ? JSON.stringify(result) : renderDaemonInspection(result, new Date().toISOString()));
    if (result.status !== "ok") process.exitCode = 1;
    return;
  }

  // Storage diagnostics read only the managed store: no git, repo or daemon needed.
  if (argv[0] === "doctor" && argv[1] === "store") {
    await runStoreDoctor({ args: argv.slice(2), stdout, stderr, root: options.storeRoot });
    return;
  }

  if (argv[0] === "protocol-version") {
    writeLine(stdout, JSON.stringify({ clientVersion: GRAFT_VERSION, protocol: DAEMON_PROTOCOL_VERSION }));
    return;
  }

  try {
    await (options.ensureGitVersion ?? (() => ensureGitVersionSupportsGraft()))();
  } catch (err: unknown) {
    process.exitCode = 1;
    writeCliError(stderr, err instanceof Error ? err.message : String(err), describeCliFailure(argv));
    return;
  }

  if (argv[0] === "init") {
    runInit({ cwd, args: argv.slice(1), stdout, stderr });
    return;
  }

  if (argv[0] === "index") {
    await runIndex({
      cwd,
      args: argv.slice(1),
      stdout,
      stderr,
      exit: options.exit,
      ...(options.graphRoot !== undefined ? { graphRoot: options.graphRoot } : {}),
    });
    return;
  }

  if (argv[0] === "serve") {
    try {
      const parsedServe = parseServeCommand(cwd, argv.slice(1));
      if (parsedServe.runtime === "daemon") {
        await (options.startDaemonBridge ?? startDaemonBackedStdioBridge)({
          ...(parsedServe.socketPath !== undefined ? { socketPath: parsedServe.socketPath } : {}),
          ...(parsedServe.spawnIfMissing !== undefined ? { spawnIfMissing: parsedServe.spawnIfMissing } : {}),
        });
        return;
      }
      await (options.startServer ?? startStdioServer)(cwd);
    } catch (err: unknown) {
      process.exitCode = 1;
      writeCliError(stderr, err instanceof Error ? err.message : String(err), describeCliFailure(argv));
    }
    return;
  }

  if (argv[0] === "daemon") {
    try {
      const parsedDaemon = parseDaemonCommand(cwd, argv.slice(1));
      if (parsedDaemon.action === "status") {
        let snapshot: DaemonStatusReadSnapshot;
        try {
          snapshot = await (options.readDaemonStatus ?? readDaemonStatusSnapshot)({
            cwd,
            ...(parsedDaemon.socketPath !== undefined ? { socketPath: parsedDaemon.socketPath } : {}),
          });
        } catch (statusError: unknown) {
          const report = classifyDaemonProtocolFailure(statusError);
          if (report === undefined) {
            throw statusError;
          }
          // The daemon is up but its protocol is legacy, incompatible or unreadable: report it, don't crash.
          if (report.exitCode === 0) {
            writeLine(stdout, renderDaemonProtocolStatus(report));
          } else {
            writeLine(stderr, renderDaemonProtocolStatus(report));
            process.exitCode = report.exitCode;
          }
          return;
        }
        writeLine(stdout, renderDaemonStatus(buildDaemonStatusModel({ cwd, snapshot })));
        return;
      }
      const daemon = await (options.startDaemon ?? startDaemonServer)(
        parsedDaemon.socketPath === undefined ? {} : { socketPath: parsedDaemon.socketPath },
      );
      writeLine(stdout, `Daemon listening on ${daemon.socketPath}`);
    } catch (err: unknown) {
      process.exitCode = 1;
      writeCliError(stderr, err instanceof Error ? err.message : String(err), describeCliFailure(argv));
    }
    return;
  }

  try {
    const parsed = parseCommand([...argv]);
    if (parsed.command === "migrate_local_history") {
      await runMigrateLocalHistory({
        cwd,
        json: parsed.json,
        stdout,
        stderr,
        ...(options.graphRoot !== undefined ? { graphRoot: options.graphRoot } : {}),
      });
      return;
    }
    if (parsed.command === "diag_local_history_dag") {
      await runLocalHistoryDag({
        cwd,
        limit: typeof parsed.args["limit"] === "number" ? parsed.args["limit"] : 12,
        json: parsed.json,
        stdout,
        stderr,
        ...(options.graphRoot !== undefined ? { graphRoot: options.graphRoot } : {}),
      });
      return;
    }
    if (parsed.command === "git_graft_enhance") {
      const since = parsed.args["since"];
      const head = parsed.args["head"];
      if (typeof since !== "string") {
        throw new Error("Missing --since");
      }
      await runGitGraftEnhance({
        cwd,
        since,
        ...(typeof head === "string" ? { head } : {}),
        json: parsed.json,
        stdout,
        invokePeer: options.invokeGitGraftEnhancePeer,
      });
      return;
    }
    if (parsed.command === "review_cooldown") {
      runReviewCooldown({
        cwd,
        json: parsed.json,
        stdout,
        ...(typeof parsed.args["pr"] === "string" ? { pr: parsed.args["pr"] } : {}),
        ...(typeof parsed.args["commentsFile"] === "string" ? { commentsFile: parsed.args["commentsFile"] } : {}),
        ...(typeof parsed.args["now"] === "string" ? { now: parsed.args["now"] } : {}),
      });
      return;
    }
    const tool = cliCommandMcpTool(parsed.command);
    if (tool === null) {
      throw new Error(`Command ${cliCommandKey(cliCommandPath(parsed.command))} has no MCP peer`);
    }
    const result = await invokePeerCommand(cwd, tool, parsed.args, {
      ...(options.graphRoot !== undefined ? { graphRoot: options.graphRoot } : {}),
    });
    emitPeerCommand(parsed.command, result, parsed.json, stdout);
  } catch (err: unknown) {
    process.exitCode = 1;
    writeCliError(stderr, err instanceof Error ? err.message : String(err), describeCliFailure(argv));
  }
}
