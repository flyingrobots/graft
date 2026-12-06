// ---------------------------------------------------------------------------
// ConverterSandbox port: run an external document converter on untrusted
// bytes under enforced limits, or refuse when a limit cannot be enforced.
// ---------------------------------------------------------------------------

/** Source formats the sandbox knows how to screen before conversion. */
export type ConverterSourceFormat = "pdf";

export interface ConverterLimits {
  /** Wall-clock deadline; the converter is killed when it passes. */
  readonly timeoutMs: number;
  /** Maximum standard output bytes; the converter is killed when exceeded. */
  readonly maxOutputBytes: number;
  /** Maximum standard error bytes kept; the rest is discarded. */
  readonly maxStderrBytes: number;
  /** Maximum resident memory; the converter is killed when a sample exceeds it. */
  readonly maxMemoryBytes: number;
}

export interface ConverterRunRequest {
  /**
   * Absolute path of the converter executable. It must be a native binary:
   * the sandbox allows exec of this path only, so a `#!` script (whose
   * interpreter is a second exec) or a launcher shim that execs another
   * program is denied.
   */
  readonly executable: string;
  readonly args: readonly string[];
  /**
   * Absolute directories the converter may read, normally its own install
   * tree. Defaults to the directory of `executable` (as given and resolved). The executable file itself is always readable.
   * `/` is refused.
   */
  readonly installRoots?: readonly string[];
  readonly sourceFormat: ConverterSourceFormat;
  /** Document bytes, delivered on the converter's standard input. */
  readonly input: Uint8Array;
  readonly limits: ConverterLimits;
}

/** The enforcement mechanisms that applied to a run. */
export interface SandboxGuarantees {
  readonly network: "denied-by-kernel-sandbox";
  readonly subprocesses: "denied-by-kernel-sandbox";
  /** Only the requested converter executable may be executed. */
  readonly exec: "converter-only";
  /** Mach service lookups (system IPC) are denied. */
  readonly ipc: "mach-lookup-denied";
  /** The converter may signal only itself. */
  readonly signals: "self-only";
  /** POSIX shared memory and semaphores are denied. */
  readonly posixIpc: "denied";
  readonly fileWrites: "scratch-directory-only";
  /**
   * File contents are readable only from the scratch directory, the install
   * roots and a fixed system allowlist. Metadata (stat) stays readable.
   */
  readonly fileReads: "allowlist-only";
  readonly environment: "fixed-sanitized";
  readonly time: "supervisor-kill";
  readonly output: "supervisor-kill";
  readonly memory: { readonly mechanism: "sampled-rss"; readonly sampleIntervalMs: number };
  readonly activeContentScreen: "uncompressed-bytes-only";
}

export type ConverterRefusalReason =
  | "active_content"
  | "unsupported_platform"
  | "unsupported_source_format"
  | "invalid_request";

export type ConverterLimitName = "time" | "output" | "memory";

export type ConverterRunResult =
  | {
      readonly outcome: "completed";
      readonly stdout: Uint8Array;
      readonly stderr: string;
      readonly stderrTruncated: boolean;
      readonly guarantees: SandboxGuarantees;
    }
  | {
      readonly outcome: "refused";
      readonly reason: ConverterRefusalReason;
      readonly details: readonly string[];
    }
  | {
      readonly outcome: "limit_exceeded";
      readonly limit: ConverterLimitName;
      readonly stderr: string;
      readonly guarantees: SandboxGuarantees;
    }
  | {
      readonly outcome: "failed";
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly stderr: string;
      readonly guarantees: SandboxGuarantees;
    };

export interface ConverterSandbox {
  run(request: ConverterRunRequest): Promise<ConverterRunResult>;
}
