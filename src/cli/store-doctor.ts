import { graftRootPath } from "../adapters/graft-root.js";
import { createRecordStore } from "../mcp/record-store.js";
import { inspectManagedStore, type StoreIntegrityReport } from "../mcp/store-diagnostics.js";
import { writeCliError } from "./cli-error.js";
import { writeLine, type Writer } from "./peer-command.js";

const USAGE = "graft doctor store [--json]";

export interface StoreDoctorOptions {
  readonly args: readonly string[];
  readonly stdout: Writer;
  readonly stderr: Writer;
  /** Store root; defaults to the per-user Graft root. */
  readonly root?: string | undefined;
}

export function renderStoreReport(report: StoreIntegrityReport): string {
  const lines = [
    "Graft Doctor: managed store",
    "",
    `status: ${report.status}`,
    `version: ${report.version.posture}${report.version.major === undefined ? "" : ` (major ${String(report.version.major)}, ${report.version.relation ?? "unknown"})`}`,
    `migration journal: ${report.journal.posture}${report.journal.phase === undefined ? "" : ` (${report.journal.phase})`}`,
    `identity: ${report.identity.posture}${report.identity.identityVersion === undefined ? "" : ` (version ${String(report.identity.identityVersion)})`}`,
    `workspaces: ${String(report.workspaces.ok)} ok of ${String(report.workspaces.total)}`,
  ];
  if (report.findings.length > 0) {
    lines.push("", "Findings");
    for (const finding of report.findings) {
      lines.push(`  ${finding.code}${finding.workspaceId === undefined ? "" : ` ${finding.workspaceId}`}`);
    }
    if (report.findingsTruncated) lines.push("  (more findings not shown)");
  }
  return lines.join("\n");
}

/** `graft doctor store`: read-only integrity report; exit code 1 unless healthy or uninitialized. */
export async function runStoreDoctor(options: StoreDoctorOptions): Promise<void> {
  const rest = [...options.args];
  const json = rest.includes("--json");
  const extra = rest.filter((arg) => arg !== "--json");
  if (extra.length > 0) {
    process.exitCode = 1;
    writeCliError(options.stderr, `Unexpected argument: ${extra[0] ?? ""}`, { usage: USAGE });
    return;
  }
  let root: string;
  try {
    root = options.root ?? graftRootPath();
  } catch (error: unknown) {
    process.exitCode = 1;
    writeCliError(options.stderr, error instanceof Error ? error.message : String(error), { usage: USAGE });
    return;
  }
  const report = await inspectManagedStore(createRecordStore({ root }));
  writeLine(options.stdout, json ? JSON.stringify(report) : renderStoreReport(report));
  if (report.status !== "healthy" && report.status !== "uninitialized") process.exitCode = 1;
}
