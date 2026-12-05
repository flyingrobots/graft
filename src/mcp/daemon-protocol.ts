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
    readonly reason: "daemon-missing-protocol" | "major-mismatch" | "daemon-minor-too-old";
    readonly message: string;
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
      message: `Daemon protocol ${formatProtocolVersion(daemon)} is incompatible with client protocol ${formatProtocolVersion(client)}.`,
    };
  }
  if (daemon.minor < client.minor) {
    return {
      compatible: false,
      reason: "daemon-minor-too-old",
      message: `Daemon protocol ${formatProtocolVersion(daemon)} is older than the client requires (${formatProtocolVersion(client)}).`,
    };
  }
  return { compatible: true };
}

export class DaemonProtocolIncompatibleError extends Error {
  readonly code = "DAEMON_PROTOCOL_INCOMPATIBLE";
  constructor(
    readonly socketPath: string,
    readonly assessment: Extract<DaemonProtocolAssessment, { compatible: false }>,
  ) {
    super(
      `${assessment.message} Restart the daemon (\`graft daemon --socket ${socketPath}\`) after upgrading, or use repo-local \`graft serve --runtime repo-local\`. The client does not fall back automatically.`,
    );
    this.name = "DaemonProtocolIncompatibleError";
  }
}
