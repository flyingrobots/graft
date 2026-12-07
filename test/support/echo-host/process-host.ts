import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { HostIdentity, HostOptions, HostTransport, HostUnderTest } from "./transport.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const HOST_CRATE = path.join(root, "native", "graft-echo-host");

/** The package identity the release expects: name, version and the generated artifact hash. */
export const EXPECTED_PACKAGE = "graft-host-package@0.1.0+1664404780b51088364e92b422c86a2e80d0fa87fbc246173f4d8fd2209067b2";

/** What the native host reports in `hello`; the release expects exactly this. */
export const NATIVE_IDENTITY: HostIdentity = {
  binary: "graft-echo-host 0.1.0",
  echoPin: "d1701c13",
  package: EXPECTED_PACKAGE,
};

function targetDir(): string {
  return process.env["CARGO_TARGET_DIR"] ?? path.join(HOST_CRATE, "target");
}

/** Builds the host. `hooks` adds the test-only feature; the default build has none. */
export function buildHost(hooks: boolean): string {
  const dir = hooks ? targetDir() : path.join(targetDir(), "production");
  const args = ["build", "--quiet", "--locked", "--manifest-path", path.join(HOST_CRATE, "Cargo.toml"), "--target-dir", dir];
  if (hooks) args.push("--features", "test-hooks");
  const built = spawnSync("cargo", args, { encoding: "utf8", timeout: 840_000, killSignal: "SIGKILL" });
  if (built.error !== undefined && (built.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Error("cargo build exceeded its 840000 ms deadline and was killed");
  if (built.status !== 0) throw new Error(`cargo build failed: ${built.stderr}${String(built.error ?? "")}`);
  return path.join(dir, "debug", "graft-echo-host");
}

function argsFor(options: HostOptions, effectsFile: string): string[] {
  const args = ["--hold-output", "--control-fd", "3", "--effects-file", effectsFile];
  if (options.indexer === true) args.push("--indexer");
  if (options.walDir !== undefined) args.push("--wal-dir", options.walDir);
  const limits = options.limits ?? {};
  if (limits.maxFrameBytes !== undefined) args.push("--max-frame-bytes", String(limits.maxFrameBytes));
  if (limits.maxRequestsInFlight !== undefined) args.push("--max-requests-in-flight", String(limits.maxRequestsInFlight));
  if (limits.maxQueuedResponses !== undefined) args.push("--max-queued-responses", String(limits.maxQueuedResponses));
  if (limits.maxResponseBytes !== undefined) args.push("--max-response-bytes", String(limits.maxResponseBytes));
  const identity = options.identity ?? {};
  if (identity.binary !== undefined) args.push("--identity-binary", identity.binary);
  if (identity.echoPin !== undefined) args.push("--identity-echo-pin", identity.echoPin);
  if (identity.package !== undefined) args.push("--identity-package", identity.package);
  const faults = options.faults ?? {};
  for (const [flag, names] of [
    ["--fault-held", faults.held],
    ["--fault-deferred", faults.deferred],
    ["--fault-indeterminate", faults.indeterminate],
    ["--fault-oversize-response", faults.oversizeResponse],
  ] as const) {
    for (const name of names ?? []) args.push(flag, name);
  }
  if (faults.occurrenceWrite === true) args.push("--fault-occurrence-write");
  if (faults.crash !== undefined) args.push("--fault-crash", `${faults.crash.point}:${faults.crash.operation}`);
  return args;
}

/**
 * Process transport over the native host (B1' T3). The host runs with output
 * held until the transport pulls, so "unread responses" is exact: a pull and a
 * release carry the number of stdin bytes written so far, and the host acts on
 * them only after it has consumed that many bytes.
 */
export class ProcessHost implements HostTransport {
  private readonly child: ChildProcess;
  private readonly dir: string;
  private readonly lines: Uint8Array[] = [];
  private readonly waiters: (() => void)[] = [];
  private partial: Buffer = Buffer.alloc(0);
  private written = 0;
  private exited = false;
  private exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
  private readonly exitWaiters: ((exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void)[] = [];

  constructor(binary: string, options: HostOptions) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-echo-host-"));
    const stderrFile = fs.openSync(path.join(this.dir, "stderr"), "w");
    this.child = spawn(binary, argsFor(options, path.join(this.dir, "effects")), {
      stdio: ["pipe", "pipe", stderrFile, "pipe"],
    });
    fs.closeSync(stderrFile);
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.onStdout(chunk);
    });
    this.child.stdin?.on("error", () => undefined);
    this.control()?.on("error", () => undefined);
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exit = { code, signal };
      for (const waiter of this.exitWaiters.splice(0)) waiter(this.exit);
      this.wake();
    });
  }

  private control(): NodeJS.WritableStream | undefined {
    return this.child.stdio[3] as NodeJS.WritableStream | undefined;
  }

  private wake(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  private onStdout(chunk: Buffer): void {
    this.partial = Buffer.concat([this.partial, chunk]);
    for (let at = this.partial.indexOf(0x0a); at >= 0; at = this.partial.indexOf(0x0a)) {
      this.lines.push(Uint8Array.from(this.partial.subarray(0, at)));
      this.partial = this.partial.subarray(at + 1);
    }
    this.wake();
  }

  write(bytes: Uint8Array): void {
    this.written += bytes.length;
    this.child.stdin?.write(bytes);
  }

  async readLine(timeoutMs: number): Promise<Uint8Array | null> {
    if (this.lines.length === 0 && !this.exited) {
      this.control()?.write(`pull ${String(this.written)}\n`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.lines.shift() ?? null;
  }

  /** Resolves with how the host ended; used to see a crash or a startup refusal. */
  whenExited(): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    const done = this.exit;
    if (done !== undefined) return Promise.resolve(done);
    return new Promise((resolve) => this.exitWaiters.push(resolve));
  }

  /** Kills the host without letting it flush, as a crash would. */
  async kill(): Promise<void> {
    this.child.kill("SIGKILL");
    await this.whenExited();
  }

  stderr(): string {
    return fs.readFileSync(path.join(this.dir, "stderr"), "utf8");
  }

  effectCount(): number {
    try {
      return Number(fs.readFileSync(path.join(this.dir, "effects"), "utf8").trim());
    } catch {
      return 0;
    }
  }

  release(): void {
    this.control()?.write(`release ${String(this.written)}\n`);
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        fs.rmSync(this.dir, { recursive: true, force: true });
        resolve();
      };
      if (this.exited) {
        finish();
        return;
      }
      this.child.once("exit", finish);
      this.child.stdin?.end();
      this.control()?.end();
      setTimeout(() => this.child.kill("SIGKILL"), 2000).unref();
    });
  }
}

export function nativeHost(binary: string): HostUnderTest {
  return {
    name: "native host",
    kind: "real",
    expected: NATIVE_IDENTITY,
    capabilities: { injectOutcomes: true },
    realOnlyPending: true,
    create: (options) => Promise.resolve(new ProcessHost(binary, options)),
  };
}
