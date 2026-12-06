// ---------------------------------------------------------------------------
// Darwin converter sandbox: implements the ConverterSandbox port on macOS
// with a kernel sandbox profile (sandbox-exec) for network, subprocess and
// file-write denial, plus supervisor-enforced time, output and sampled
// memory limits. Every other platform is refused, never run unsandboxed.
// ---------------------------------------------------------------------------

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findPdfActiveContent } from "../policy/pdf-active-content.js";
import type {
  ConverterLimitName,
  ConverterLimits,
  ConverterRunRequest,
  ConverterRunResult,
  ConverterSandbox,
  SandboxGuarantees,
} from "../ports/converter-sandbox.js";

export interface DarwinConverterSandboxOptions {
  /** Existing directory under which each run gets a private scratch directory. */
  readonly scratchRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly sandboxExecPath?: string;
  readonly memorySampleIntervalMs?: number;
}

const DEFAULT_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DEFAULT_MEMORY_SAMPLE_INTERVAL_MS = 50;
const PS_PATH = "/bin/ps";

const SYSTEM_READ_ROOTS = ["/usr/lib", "/System", "/Library/Apple", "/private/var/db/dyld"];
// "/" itself is needed by dyld; its listing reveals only top-level names.
const SYSTEM_READ_LITERALS = ["/", "/dev/null", "/dev/urandom", "/dev/random"];

function sandboxString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

/** The kernel sandbox profile. Exported for review; not a public contract. */
export function darwinSandboxProfile(
  scratchDir: string,
  executables: readonly string[],
  readRoots: readonly string[] = [],
): string {
  const execAllow = executables.map((file) => `(literal ${sandboxString(file)})`).join(" ");
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny process-fork)",
    // Only the converter itself may be executed; it cannot exec another program.
    "(deny process-exec)",
    `(allow process-exec ${execAllow})`,
    // No IPC to system services (which could perform network or file work on its behalf).
    "(deny mach-lookup)",
    // Signals only to itself, so a converter cannot signal the supervisor or
    // daemon. `(deny signal (target others))` alone does not deny signals to
    // the parent under sandbox-exec, so deny all and re-allow self.
    "(deny signal)",
    "(allow signal (target self))",
    // No POSIX shared memory or semaphores.
    "(deny ipc-posix*)",
    // File contents (and directory listings) are readable only from the
    // scratch directory, the install roots and what a native binary needs to
    // load. Metadata stays allowed so path traversal and dyld still work.
    "(deny file-read-data)",
    `(allow file-read-data ${[scratchDir, ...readRoots, ...SYSTEM_READ_ROOTS].map((dir) => `(subpath ${sandboxString(dir)})`).join(" ")} ${[...SYSTEM_READ_LITERALS, ...executables].map((file) => `(literal ${sandboxString(file)})`).join(" ")})`,
    "(deny file-write*)",
    `(allow file-write* (subpath ${sandboxString(scratchDir)}) (literal "/dev/null"))`,
  ].join("\n");
}

function invalidLimits(limits: ConverterLimits): string[] {
  const problems: string[] = [];
  const positive: [string, number][] = [
    ["timeoutMs", limits.timeoutMs],
    ["maxOutputBytes", limits.maxOutputBytes],
    ["maxMemoryBytes", limits.maxMemoryBytes],
  ];
  for (const [name, value] of positive) {
    if (!Number.isSafeInteger(value) || value <= 0) problems.push(`${name} must be a positive integer`);
  }
  if (!Number.isSafeInteger(limits.maxStderrBytes) || limits.maxStderrBytes < 0) {
    problems.push("maxStderrBytes must be a non-negative integer");
  }
  return problems;
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function installReadRoots(
  request: ConverterRunRequest,
  executables: readonly string[],
): Promise<string[]> {
  const declared = request.installRoots ?? executables.map((file) => path.dirname(file));
  const roots = new Set<string>();
  for (const dir of declared) {
    roots.add(dir);
    try {
      roots.add(await fs.realpath(dir));
    } catch {
      // A missing root grants nothing.
    }
  }
  return [...roots];
}

function residentBytes(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(PS_PATH, ["-o", "rss=", "-p", String(pid)], { env: {} }, (error, stdout) => {
      if (error !== null) {
        resolve(null);
        return;
      }
      const kib = Number.parseInt(stdout.trim(), 10);
      resolve(Number.isFinite(kib) ? kib * 1024 : null);
    });
  });
}

class DarwinConverterSandbox implements ConverterSandbox {
  private readonly platform: NodeJS.Platform;
  private readonly sandboxExecPath: string;
  private readonly sampleIntervalMs: number;

  constructor(private readonly options: DarwinConverterSandboxOptions) {
    this.platform = options.platform ?? process.platform;
    this.sandboxExecPath = options.sandboxExecPath ?? DEFAULT_SANDBOX_EXEC;
    this.sampleIntervalMs = options.memorySampleIntervalMs ?? DEFAULT_MEMORY_SAMPLE_INTERVAL_MS;
  }

  async run(request: ConverterRunRequest): Promise<ConverterRunResult> {
    // Request refusals come first so they are the same on every host.
    const problems = invalidLimits(request.limits);
    if (!path.isAbsolute(request.executable)) problems.push("executable must be an absolute path");
    for (const root of request.installRoots ?? []) {
      if (!path.isAbsolute(root) || path.resolve(root) === path.parse(root).root) {
        problems.push("installRoots must be absolute directories other than the filesystem root");
        break;
      }
    }
    if (problems.length > 0) return refused("invalid_request", problems);

    const format: string = request.sourceFormat;
    if (format !== "pdf") return refused("unsupported_source_format", [format]);
    const active = findPdfActiveContent(request.input);
    if (active.length > 0) return refused("active_content", active);

    if (this.platform !== "darwin") {
      return refused("unsupported_platform", [
        `no converter sandbox with network isolation is implemented for ${this.platform}`,
      ]);
    }
    if (!(await isExecutable(this.sandboxExecPath))) {
      return refused("unsupported_platform", ["kernel sandbox tool is unavailable"]);
    }

    const scratchDir = await fs.realpath(
      await fs.mkdtemp(path.join(this.options.scratchRoot, "run-")),
    );
    try {
      let resolved = request.executable;
      try {
        resolved = await fs.realpath(request.executable);
      } catch {
        // A missing executable fails at exec time and is reported as `failed`.
      }
      const executables = [...new Set([request.executable, resolved])];
      const readRoots = await installReadRoots(request, executables);
      return await this.supervise(request, scratchDir, executables, readRoots);
    } finally {
      await fs.rm(scratchDir, { recursive: true, force: true });
    }
  }

  private guarantees(): SandboxGuarantees {
    return {
      network: "denied-by-kernel-sandbox",
      subprocesses: "denied-by-kernel-sandbox",
      exec: "converter-only",
      ipc: "mach-lookup-denied",
      signals: "self-only",
      posixIpc: "denied",
      fileWrites: "scratch-directory-only",
      fileReads: "allowlist-only",
      environment: "fixed-sanitized",
      time: "supervisor-kill",
      output: "supervisor-kill",
      memory: { mechanism: "sampled-rss", sampleIntervalMs: this.sampleIntervalMs },
      activeContentScreen: "uncompressed-bytes-only",
    };
  }

  private supervise(
    request: ConverterRunRequest,
    scratchDir: string,
    executables: readonly string[],
    readRoots: readonly string[],
  ): Promise<ConverterRunResult> {
    const { limits } = request;
    const guarantees = this.guarantees();
    const child = spawn(
      this.sandboxExecPath,
      ["-p", darwinSandboxProfile(scratchDir, executables, readRoots), request.executable, ...request.args],
      {
        cwd: scratchDir,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: scratchDir, TMPDIR: scratchDir },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    return new Promise((resolve) => {
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderr = Buffer.alloc(0);
      let stderrTruncated = false;
      let breached: ConverterLimitName | null = null;
      let spawnError: Error | null = null;

      const breach = (limit: ConverterLimitName): void => {
        breached ??= limit;
        child.kill("SIGKILL");
      };

      const deadline = setTimeout(() => { breach("time"); }, limits.timeoutMs);
      const sampler = setInterval(() => {
        const pid = child.pid;
        if (pid === undefined) return;
        void residentBytes(pid).then((bytes) => {
          if (bytes !== null && bytes > limits.maxMemoryBytes) breach("memory");
        });
      }, this.sampleIntervalMs);

      child.stdout.on("data", (chunk: Buffer) => {
        if (breached !== null) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > limits.maxOutputBytes) {
          breach("output");
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const room = limits.maxStderrBytes - stderr.length;
        if (chunk.length > room) stderrTruncated = true;
        if (room > 0) stderr = Buffer.concat([stderr, chunk.subarray(0, room)]);
      });
      // A converter may exit without reading its input; that is not an error.
      child.stdin.on("error", () => undefined);
      child.stdin.end(Buffer.from(request.input));

      child.on("error", (error) => { spawnError = error; });
      child.on("close", (code, signal) => {
        clearTimeout(deadline);
        clearInterval(sampler);
        const stderrText = stderr.toString("utf-8");
        if (breached !== null) {
          resolve({ outcome: "limit_exceeded", limit: breached, stderr: stderrText, guarantees });
        } else if (code === 0 && spawnError === null) {
          resolve({
            outcome: "completed",
            stdout: new Uint8Array(Buffer.concat(stdoutChunks)),
            stderr: stderrText,
            stderrTruncated,
            guarantees,
          });
        } else {
          resolve({
            outcome: "failed",
            exitCode: code,
            signal,
            stderr: spawnError === null ? stderrText : `${stderrText}${String(spawnError)}`,
            guarantees,
          });
        }
      });
    });
  }
}

function refused(
  reason: "active_content" | "unsupported_platform" | "unsupported_source_format" | "invalid_request",
  details: readonly string[],
): ConverterRunResult {
  return { outcome: "refused", reason, details };
}

export function createDarwinConverterSandbox(options: DarwinConverterSandboxOptions): ConverterSandbox {
  return new DarwinConverterSandbox(options);
}
