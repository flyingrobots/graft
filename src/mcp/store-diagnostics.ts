import type { RecordStore } from "./record-store.js";
import {
  STORE_FORMAT_MAJOR,
  STORE_IDENTITY_PATH,
  STORE_JOURNAL_PATH,
  STORE_VERSION_PATH,
  isIdentityRecord,
  isJournal,
  isMarker,
} from "./store-migration.js";
import { IDENTITY_VERSION } from "./workspace-registry.js";
import { isWorkspaceId, isWorkspaceMetadata } from "./workspace-record-registry.js";

const MAX_FINDINGS = 100;

export type RecordPosture = "absent" | "ok" | "malformed" | "quarantined" | "unreadable";
export type StoreIntegrityStatus = "uninitialized" | "healthy" | "attention" | "unsafe";
export type JournalPhase = "begun" | "committed" | "rolling-back" | "rolled-back";

export type StoreFindingCode =
  | "VERSION_MALFORMED" | "VERSION_QUARANTINED" | "VERSION_UNREADABLE"
  | "JOURNAL_MALFORMED" | "JOURNAL_QUARANTINED" | "JOURNAL_UNREADABLE"
  | "IDENTITY_MALFORMED" | "IDENTITY_QUARANTINED" | "IDENTITY_UNREADABLE"
  | "IDENTITY_MISSING" | "IDENTITY_VERSION_MISMATCH"
  | "STORE_MAJOR_NEWER" | "STORE_MAJOR_OLDER"
  | "MIGRATION_PENDING" | "JOURNAL_WITHOUT_MARKER"
  | "WORKSPACE_MALFORMED" | "WORKSPACE_QUARANTINED" | "WORKSPACE_UNREADABLE";

export interface StoreFinding {
  readonly code: StoreFindingCode;
  readonly workspaceId?: string;
}

export interface StoreIntegrityReport {
  readonly status: StoreIntegrityStatus;
  readonly version: {
    readonly posture: RecordPosture;
    readonly major?: number;
    readonly minor?: number;
    readonly relation?: "current" | "older" | "newer";
  };
  readonly journal: { readonly posture: RecordPosture; readonly phase?: JournalPhase };
  readonly identity: { readonly posture: RecordPosture; readonly identityVersion?: number };
  readonly workspaces: { readonly total: number; readonly ok: number };
  readonly findings: readonly StoreFinding[];
  readonly findingsTruncated: boolean;
}

type Probe<T> =
  | { readonly posture: "ok"; readonly data: T }
  | { readonly posture: Exclude<RecordPosture, "ok"> };

/** One side-effect-free read. A record that is gone but has a quarantined copy is `quarantined`. */
async function probe<T>(store: RecordStore, relPath: string, guard: (value: unknown) => value is T): Promise<Probe<T>> {
  try {
    const read = await store.read(relPath, guard, { quarantine: false });
    if (read.status === "ok") return { posture: "ok", data: read.data };
    if (read.status === "quarantined") return { posture: "malformed" };
    return (await store.findQuarantine(relPath)) === undefined ? { posture: "absent" } : { posture: "quarantined" };
  } catch {
    return { posture: "unreadable" };
  }
}

/**
 * Inspect the managed store without changing it: every read is non-quarantining and
 * lock-free. The report is a fresh projection of closed codes, numbers and validated
 * workspace IDs; no record content, path or error text is copied into it.
 */
export async function inspectManagedStore(store: RecordStore): Promise<StoreIntegrityReport> {
  const findings: StoreFinding[] = [];
  const severities = new Set<"unsafe" | "attention">();
  const add = (code: StoreFindingCode, severity: "unsafe" | "attention", workspaceId?: string): void => {
    severities.add(severity);
    findings.push(workspaceId === undefined ? { code } : { code, workspaceId });
  };

  const marker = await probe(store, STORE_VERSION_PATH, isMarker);
  const journal = await probe(store, STORE_JOURNAL_PATH, isJournal);
  const identity = await probe(store, STORE_IDENTITY_PATH, isIdentityRecord);

  const version: { posture: RecordPosture; major?: number; minor?: number; relation?: "current" | "older" | "newer" } = {
    posture: marker.posture,
  };
  if (marker.posture === "ok") {
    version.major = marker.data.major;
    version.minor = marker.data.minor;
    version.relation = marker.data.major === STORE_FORMAT_MAJOR ? "current" : marker.data.major > STORE_FORMAT_MAJOR ? "newer" : "older";
    if (version.relation === "newer") add("STORE_MAJOR_NEWER", "unsafe");
    if (version.relation === "older") add("STORE_MAJOR_OLDER", "attention");
  } else if (marker.posture === "malformed") add("VERSION_MALFORMED", "unsafe");
  else if (marker.posture === "quarantined") add("VERSION_QUARANTINED", "unsafe");
  else if (marker.posture === "unreadable") add("VERSION_UNREADABLE", "unsafe");

  const journalView: { posture: RecordPosture; phase?: JournalPhase } = { posture: journal.posture };
  if (journal.posture === "ok") {
    journalView.phase = journal.data.phase;
    if (journal.data.phase === "begun" || journal.data.phase === "rolling-back") add("MIGRATION_PENDING", "attention");
    if (marker.posture === "absent") add("JOURNAL_WITHOUT_MARKER", "unsafe");
  } else if (journal.posture === "malformed") add("JOURNAL_MALFORMED", "unsafe");
  else if (journal.posture === "quarantined") add("JOURNAL_QUARANTINED", "unsafe");
  else if (journal.posture === "unreadable") add("JOURNAL_UNREADABLE", "unsafe");

  const identityView: { posture: RecordPosture; identityVersion?: number } = { posture: identity.posture };
  if (identity.posture === "ok") {
    identityView.identityVersion = identity.data.identityVersion;
    if (identity.data.identityVersion !== IDENTITY_VERSION) add("IDENTITY_VERSION_MISMATCH", "unsafe");
  } else if (identity.posture === "malformed") add("IDENTITY_MALFORMED", "unsafe");
  else if (identity.posture === "quarantined") add("IDENTITY_QUARANTINED", "unsafe");
  else if (identity.posture === "unreadable") add("IDENTITY_UNREADABLE", "unsafe");
  else if (marker.posture === "ok" && marker.data.major >= STORE_FORMAT_MAJOR) add("IDENTITY_MISSING", "unsafe");

  let total = 0;
  let okCount = 0;
  let names: readonly string[] = [];
  try {
    names = await store.listNames("workspaces");
  } catch {
    add("WORKSPACE_UNREADABLE", "unsafe");
  }
  for (const name of names.filter(isWorkspaceId).sort()) {
    const result = await probe(
      store,
      `workspaces/${name}/metadata.json`,
      (value): value is object => isWorkspaceMetadata(value) && value.workspaceId === name,
    );
    if (result.posture === "absent") continue;
    total += 1;
    if (result.posture === "ok") okCount += 1;
    else if (result.posture === "malformed") add("WORKSPACE_MALFORMED", "attention", name);
    else if (result.posture === "quarantined") add("WORKSPACE_QUARANTINED", "attention", name);
    else add("WORKSPACE_UNREADABLE", "attention", name);
  }

  const untouched = marker.posture === "absent" && journal.posture === "absent" && identity.posture === "absent"
    && total === 0 && findings.length === 0;
  const status: StoreIntegrityStatus = severities.has("unsafe") ? "unsafe" : severities.has("attention") ? "attention" : untouched ? "uninitialized" : "healthy";
  return {
    status,
    version,
    journal: journalView,
    identity: identityView,
    workspaces: { total, ok: okCount },
    findings: findings.slice(0, MAX_FINDINGS),
    findingsTruncated: findings.length > MAX_FINDINGS,
  };
}
