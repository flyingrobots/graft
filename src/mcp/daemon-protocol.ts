import { z } from "zod";

/**
 * Daemon wire-protocol version. Bump `major` for breaking changes to the
 * daemon HTTP/MCP surface; bump `minor` for additive changes. A client and
 * daemon are compatible when majors match and the daemon's minor is at least
 * the client's minimum required minor.
 */
export const DAEMON_PROTOCOL_VERSION = { major: 1, minor: 0 } as const;

export const daemonProtocolSchema = z.object({
  major: z.number().int().nonnegative(),
  minor: z.number().int().nonnegative(),
});

export type DaemonProtocolVersion = z.infer<typeof daemonProtocolSchema>;

export type DaemonProtocolAssessment =
  | { readonly compatible: true }
  | {
    readonly compatible: false;
    readonly reason: "daemon-probe-failed" | "daemon-missing-protocol" | "major-mismatch" | "daemon-minor-too-old";
    readonly message: string;
    /** The version the daemon advertised, when it advertised one. */
    readonly daemon?: DaemonProtocolVersion;
  };

export function formatProtocolVersion(version: DaemonProtocolVersion): string {
  return `${String(version.major)}.${String(version.minor)}`;
}

/** Parse the `protocol` field of a health payload; undefined when absent or malformed. */
export function parseAdvertisedProtocol(health: unknown): DaemonProtocolVersion | undefined {
  if (typeof health !== "object" || health === null || !("protocol" in health)) {
    return undefined;
  }
  const parsed = daemonProtocolSchema.safeParse(health.protocol);
  return parsed.success ? parsed.data : undefined;
}

/** Outcome of asking a daemon for its protocol: no usable answer, or an answer (possibly without `protocol`). */
export type DaemonProbeResult =
  | { readonly status: "failed"; readonly detail: string; readonly retryable?: boolean }
  | { readonly status: "answered"; readonly protocol: DaemonProtocolVersion | undefined };

export function assessDaemonProbe(
  probe: DaemonProbeResult,
  client: DaemonProtocolVersion = DAEMON_PROTOCOL_VERSION,
): DaemonProtocolAssessment {
  if (probe.status === "failed") {
    return {
      compatible: false,
      reason: "daemon-probe-failed",
      message: `Could not read the daemon's protocol version (${probe.detail}).`,
    };
  }
  return assessDaemonProtocol(probe.protocol, client);
}

export function assessDaemonProtocol(
  daemon: DaemonProtocolVersion | undefined,
  client: DaemonProtocolVersion = DAEMON_PROTOCOL_VERSION,
): DaemonProtocolAssessment {
  if (daemon === undefined) {
    return {
      compatible: false,
      reason: "daemon-missing-protocol",
      message: "The running daemon does not advertise a protocol version (it predates negotiation).",
    };
  }
  if (daemon.major !== client.major) {
    return {
      compatible: false,
      reason: "major-mismatch",
      daemon,
      message: `Daemon protocol ${formatProtocolVersion(daemon)} is incompatible with client protocol ${formatProtocolVersion(client)}.`,
    };
  }
  if (daemon.minor < client.minor) {
    return {
      compatible: false,
      reason: "daemon-minor-too-old",
      daemon,
      message: `Daemon protocol ${formatProtocolVersion(daemon)} is older than the client requires (${formatProtocolVersion(client)}).`,
    };
  }
  return { compatible: true };
}

/** The daemon answered its health check but its protocol could not be read before the deadline. */
export class DaemonProtocolProbeFailedError extends Error {
  readonly code = "DAEMON_PROTOCOL_PROBE_FAILED";
  constructor(
    readonly socketPath: string,
    readonly detail: string,
  ) {
    super(`The daemon on ${socketPath} is up, but its protocol version could not be read: ${detail}. It may be busy; retry shortly.`);
    this.name = "DaemonProtocolProbeFailedError";
  }
}

export class DaemonProtocolIncompatibleError extends Error {
  readonly code = "DAEMON_PROTOCOL_INCOMPATIBLE";
  constructor(
    readonly socketPath: string,
    readonly assessment: Extract<DaemonProtocolAssessment, { compatible: false }>,
    ownerFilePath?: string,
  ) {
    const owner = ownerFilePath ?? "the daemon root's daemon-owner.json";
    super([
      `${assessment.message} The client does not fall back automatically.`,
      "To use a matching daemon:",
      `1. Find the running daemon's PID. Any daemon version: \`lsof -t ${socketPath}\` (or \`fuser ${socketPath}\`). Newer daemons also report it through \`graft daemon inspect --socket ${socketPath}\` ("Daemon: PID <n>") and in "pid" in ${owner}.`,
      "2. Stop it gracefully with `kill -TERM <pid>` (it removes its socket on shutdown).",
      `3. Start the new one: \`graft daemon --socket ${socketPath}\`, or rerun \`graft serve --runtime daemon\`, which auto-starts it.`,
      "Alternatively run `graft serve --runtime repo-local`.",
    ].join("\n"));
    this.name = "DaemonProtocolIncompatibleError";
  }
}
