/**
 * Test-only seam for the graft-echo-host/1 protocol (B1' T2).
 *
 * The conformance suite drives a `HostTransport`; the TypeScript fake host
 * implements it here, and the process transport over the native host
 * implements it in B1' T3. Nothing under `src/` may import this module.
 */

export interface HostLimits {
  readonly maxFrameBytes: number;
  readonly maxRequestsInFlight: number;
  readonly maxQueuedResponses: number;
  readonly maxResponseBytes: number;
}

export interface HostIdentity {
  readonly binary: string;
  readonly echoPin: string;
  readonly package: string;
}

/**
 * Operation names that make a host produce an outcome an ordinary request
 * cannot reach. A host that cannot honour a plan reports so through
 * `HostCapabilities` and the suite skips the dependent cases.
 */
export interface FaultPlan {
  /** Stays admitted and unsettled until `release()` is called. */
  readonly held?: readonly string[];
  /** Ends in the `deferred` stage. */
  readonly deferred?: readonly string[];
  /** Ends in the `indeterminate` stage. */
  readonly indeterminate?: readonly string[];
  /** Produces a response larger than `maxResponseBytes`. */
  readonly oversizeResponse?: readonly string[];
  /** The occurrence node cannot be written, so the tick must not report a commit. */
  readonly occurrenceWrite?: boolean;
  /**
   * The host aborts when a submission for `operation` reaches `point`: a
   * deterministic crash seam, so a test never races a signal against the host.
   */
  readonly crash?: { readonly point: "before-admission" | "after-admission" | "after-commit"; readonly operation: string };
}

export interface HostOptions {
  readonly limits?: Partial<HostLimits>;
  readonly identity?: Partial<HostIdentity>;
  /** True when the session is the daemon's committed-history indexer path. */
  readonly indexer?: boolean;
  readonly faults?: FaultPlan;
  /**
   * Directory of the namespace WAL. The native host stores occurrences there;
   * the fake has no WAL and ignores it. Absent means a WAL in memory.
   */
  readonly walDir?: string;
}

export interface HostCapabilities {
  /** The host honours `HostOptions.faults` and `release()`. */
  readonly injectOutcomes: boolean;
}

export interface HostTransport {
  /** Appends raw bytes to the host's stdin. */
  write(bytes: Uint8Array): void;
  /**
   * Next stdout line without its newline, or `null` when none arrives within
   * `timeoutMs`.
   */
  readLine(timeoutMs: number): Promise<Uint8Array | null>;
  /** Everything the host wrote to stderr so far. */
  stderr(): string;
  /**
   * Committed effects so far, one per occurrence. A resubmission or replay
   * must add none. A real host exposes this through a test-only observer.
   */
  effectCount(): number;
  /** Lets held operations settle. Only meaningful with `injectOutcomes`. */
  release(): void;
  close(): Promise<void>;
}

export type HostFactory = (options: HostOptions) => Promise<HostTransport>;

export interface HostUnderTest {
  readonly name: string;
  /** `fake` skips the real-only groups; `real` must pass them. */
  readonly kind: "fake" | "real";
  /** The identity the release expects `hello` to report. */
  readonly expected: HostIdentity;
  readonly capabilities: HostCapabilities;
  /**
   * True while a real host does not implement the real-only groups yet (the
   * native skeleton, B1' T3). They are then reported as todo, never passed, and
   * the flag is removed when the task that owns them lands.
   */
  readonly realOnlyPending?: boolean;
  readonly create: HostFactory;
}
