import {
  DAEMON_PROTOCOL_VERSION,
  DaemonProtocolIncompatibleError,
  DaemonProtocolProbeFailedError,
  formatProtocolVersion,
} from "../mcp/daemon-protocol.js";

/** How `graft daemon status` reports a daemon whose protocol could not be used. */
export interface DaemonProtocolStatusReport {
  readonly kind: "legacy" | "incompatible" | "unknown";
  readonly socketPath: string;
  /** Daemon is known to be running; false when its state could not be determined. */
  readonly running: boolean;
  /** "newer" or "older" than this client, for an incompatible daemon that advertised a version. */
  readonly relation?: "newer" | "older";
  readonly exitCode: 0 | 1;
  readonly message: string;
}

/** Classify a protocol failure; undefined when the error is not a protocol failure. */
export function classifyDaemonProtocolFailure(error: unknown): DaemonProtocolStatusReport | undefined {
  if (error instanceof DaemonProtocolProbeFailedError) {
    return { kind: "unknown", socketPath: error.socketPath, running: false, exitCode: 1, message: error.message };
  }
  if (!(error instanceof DaemonProtocolIncompatibleError)) {
    return undefined;
  }
  const { assessment, socketPath, message } = error;
  if (assessment.reason === "daemon-missing-protocol") {
    return { kind: "legacy", socketPath, running: true, exitCode: 0, message };
  }
  if (assessment.reason === "daemon-probe-failed") {
    return { kind: "unknown", socketPath, running: false, exitCode: 1, message };
  }
  const daemon = assessment.daemon;
  const client = DAEMON_PROTOCOL_VERSION;
  const newer = daemon !== undefined
    && (daemon.major > client.major || (daemon.major === client.major && daemon.minor > client.minor));
  return {
    kind: "incompatible",
    socketPath,
    running: true,
    ...(daemon !== undefined ? { relation: newer ? "newer" as const : "older" as const } : {}),
    exitCode: 0,
    message,
  };
}

export function renderDaemonProtocolStatus(report: DaemonProtocolStatusReport): string {
  const protocol = report.kind === "legacy"
    ? "legacy (no protocol advertised)"
    : report.kind === "incompatible"
      ? `incompatible${report.relation !== undefined ? ` (daemon is ${report.relation} than client ${formatProtocolVersion(DAEMON_PROTOCOL_VERSION)})` : ""}`
      : "unknown";
  return [
    "Daemon Status",
    `socket: ${report.socketPath}`,
    `state: ${report.running ? "running" : "unknown"}`,
    `protocol: ${protocol}`,
    "",
    report.message,
  ].join("\n");
}
