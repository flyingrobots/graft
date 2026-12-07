import { isDeepStrictEqual } from "node:util";
import type { RecordStore } from "./record-store.js";
import { RecordGenerationConflictError } from "./record-store.js";

/** The store format major this build writes and understands. */
export const STORE_FORMAT_MAJOR = 2;

export const STORE_VERSION_PATH = "store/version.json";
export const STORE_JOURNAL_PATH = "store/migration-journal.json";
export const STORE_IDENTITY_PATH = "store/identity.json";
const MAX_ATTEMPTS = 16;

export interface StoreStepContext {
  readonly store: RecordStore;
}

export interface MigrationStep {
  readonly from: number;
  readonly to: number;
  readonly id: string;
  /** Store-relative records the step may rewrite; their old state is journaled first. */
  readonly records: readonly string[];
  /** Must be idempotent: recovery and concurrent openers may run it again. */
  readonly apply: (context: StoreStepContext) => Promise<void>;
}

export interface OpenManagedStoreOptions {
  readonly store: RecordStore;
  readonly steps: readonly MigrationStep[];
  /** Defaults to STORE_FORMAT_MAJOR; overridable so the shell can be tested with real chains. */
  readonly targetMajor?: number | undefined;
  /**
   * The identity version this build derives workspace IDs with. When set, opening
   * refuses a store whose identity record is missing, newer or older.
   */
  readonly identityVersion?: number | undefined;
  /** Allow migrating forward again after `rollbackManagedStore`; otherwise that refuses. */
  readonly resumeAfterRollback?: boolean | undefined;
}

export type RollbackResult =
  | { readonly status: "rolled-back"; readonly from: number }
  | { readonly status: "already-rolled-back"; readonly from: number };

export type OpenManagedStoreResult =
  | { readonly status: "current"; readonly major: number }
  | { readonly status: "migrated"; readonly from: number; readonly major: number };

/** The store cannot be opened safely; nothing was changed. */
export class StoreVersionRefusedError extends Error {
  public constructor(public readonly reason: string) {
    super(`Refusing to open the managed store: ${reason}`);
    this.name = "StoreVersionRefusedError";
  }
}

export interface VersionMarker {
  readonly major: number;
  readonly minor: number;
}

export interface Backup {
  readonly path: string;
  readonly generation: number;
  readonly data: unknown;
}

export interface IdentityRecord {
  readonly identityVersion: number;
}

export interface Journal {
  readonly phase: "begun" | "committed" | "rolling-back" | "rolled-back";
  readonly from: number;
  readonly to: number;
  readonly stepId: string;
  readonly backups: readonly Backup[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isMajor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isMarker(value: unknown): value is VersionMarker {
  return isObject(value)
    && onlyKeys(value, ["major", "minor"])
    && isMajor(value["major"])
    && typeof value["minor"] === "number"
    && Number.isSafeInteger(value["minor"])
    && value["minor"] >= 0;
}

function isBackup(value: unknown): value is Backup {
  return isObject(value)
    && onlyKeys(value, ["path", "generation", "data"])
    && typeof value["path"] === "string"
    && typeof value["generation"] === "number"
    && Number.isSafeInteger(value["generation"])
    && value["generation"] >= 0
    && "data" in value;
}

export function isJournal(value: unknown): value is Journal {
  return isObject(value)
    && onlyKeys(value, ["phase", "from", "to", "stepId", "backups"])
    && (value["phase"] === "begun" || value["phase"] === "committed"
      || value["phase"] === "rolling-back" || value["phase"] === "rolled-back")
    && isMajor(value["from"])
    && isMajor(value["to"])
    && typeof value["stepId"] === "string"
    && Array.isArray(value["backups"])
    && value["backups"].every(isBackup);
}

export function isIdentityRecord(value: unknown): value is IdentityRecord {
  return isObject(value) && onlyKeys(value, ["identityVersion"]) && isMajor(value["identityVersion"]);
}

/**
 * Create the identity record if absent. An existing valid record is kept as is; a
 * malformed or quarantined one refuses. Safe to run again and under concurrency.
 */
export async function stampIdentityRecord(store: RecordStore, identityVersion: number): Promise<void> {
  const existing = await store.read(STORE_IDENTITY_PATH, isIdentityRecord, { failClosedOnQuarantine: true });
  if (existing.status === "quarantined") {
    throw new StoreVersionRefusedError("the identity record is malformed or quarantined");
  }
  if (existing.status === "ok") return;
  try {
    await store.write(STORE_IDENTITY_PATH, { identityVersion }, { expectedGeneration: 0, failClosedOnQuarantine: true });
  } catch (error: unknown) {
    if (!(error instanceof RecordGenerationConflictError)) throw error;
  }
}

async function assertIdentityVersion(store: RecordStore, supported: number): Promise<void> {
  const record = await store.read(STORE_IDENTITY_PATH, isIdentityRecord, { failClosedOnQuarantine: true });
  if (record.status === "quarantined") {
    throw new StoreVersionRefusedError("the identity record is malformed or quarantined");
  }
  if (record.status === "absent") {
    throw new StoreVersionRefusedError("the identity record is missing");
  }
  if (record.data.identityVersion > supported) {
    throw new StoreVersionRefusedError(
      `identity version ${String(record.data.identityVersion)} is newer than supported version ${String(supported)}`,
    );
  }
  if (record.data.identityVersion < supported) {
    throw new StoreVersionRefusedError(
      `identity version ${String(record.data.identityVersion)} is older than ${String(supported)}; `
      + "changing derived workspace IDs needs an explicit rebind plan and is never merged on open",
    );
  }
}

/** Restore each backed-up record (removing ones that did not exist). Idempotent; fails closed on quarantine. */
async function restoreBackups(store: RecordStore, backups: readonly Backup[]): Promise<void> {
  for (const backup of backups) {
    const current = await store.read(backup.path, (_v): _v is unknown => true, { failClosedOnQuarantine: true });
    if (current.status === "quarantined") {
      throw new StoreVersionRefusedError(`record ${backup.path} is quarantined; refusing to roll back over it`);
    }
    if (backup.generation === 0) {
      if (current.status === "ok") await store.remove(backup.path, { expectedGeneration: current.generation });
    } else if (current.status !== "ok" || !isDeepStrictEqual(current.data, backup.data)) {
      await store.write(backup.path, backup.data, {
        expectedGeneration: current.status === "ok" ? current.generation : 0,
      });
    }
  }
}

function validateChain(steps: readonly MigrationStep[], from: number, target: number): void {
  for (let major = from; major < target; major += 1) {
    const matches = steps.filter((s) => s.from === major);
    const only = matches[0];
    if (matches.length !== 1 || only?.to !== major + 1) {
      throw new StoreVersionRefusedError(`no single migration step from major ${String(major)} to ${String(major + 1)}`);
    }
  }
}

export async function openManagedStore(options: OpenManagedStoreOptions): Promise<OpenManagedStoreResult> {
  const { store, steps } = options;
  const target = options.targetMajor ?? STORE_FORMAT_MAJOR;
  let migratedFrom: number | undefined;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      const outcome = await settle();
      if (outcome === "again") continue;
      return outcome;
    } catch (error: unknown) {
      if (error instanceof RecordGenerationConflictError) continue;
      throw error;
    }
  }
  throw new StoreVersionRefusedError("the store kept changing under concurrent openers");

  /**
   * An opener that stalled inside `apply` may write migrated records after a rollback
   * restored them. Its marker write then loses the compare-and-set; if the journal shows
   * that rollback, put the records back so no migrated data outlives it.
   */
  async function undoLeakedApply(pending: Journal): Promise<void> {
    const now = await store.read(STORE_JOURNAL_PATH, isJournal, { failClosedOnQuarantine: true });
    if (now.status !== "ok") return;
    const j = now.data;
    const same = j.stepId === pending.stepId && j.from === pending.from && j.to === pending.to;
    if (same && (j.phase === "rolling-back" || j.phase === "rolled-back")) {
      await restoreBackups(store, j.backups);
    }
  }

  async function settle(): Promise<OpenManagedStoreResult | "again"> {
    const marker = await store.read(STORE_VERSION_PATH, isMarker, { failClosedOnQuarantine: true });
    if (marker.status === "quarantined") {
      throw new StoreVersionRefusedError("the version marker is malformed or quarantined");
    }
    const journal = await store.read(STORE_JOURNAL_PATH, isJournal, { failClosedOnQuarantine: true });
    if (journal.status === "quarantined") {
      throw new StoreVersionRefusedError("the migration journal is malformed or quarantined");
    }

    if (marker.status === "absent") {
      if (journal.status !== "absent") {
        throw new StoreVersionRefusedError("a migration journal exists without a version marker");
      }
      if (options.identityVersion !== undefined) {
        await stampIdentityRecord(store, options.identityVersion);
        await assertIdentityVersion(store, options.identityVersion);
      }
      await store.write(STORE_VERSION_PATH, { major: target, minor: 0 }, { expectedGeneration: 0 });
      return { status: "current", major: target };
    }
    if (marker.data.major > target) {
      throw new StoreVersionRefusedError(
        `store major ${String(marker.data.major)} is newer than supported major ${String(target)}`,
      );
    }

    if (journal.status === "ok" && journal.data.phase === "rolling-back") {
      throw new StoreVersionRefusedError("a rollback is in progress; retry once it completes");
    }

    if (journal.status === "ok" && journal.data.phase === "begun") {
      const pending = journal.data;
      const known = steps.find((s) => s.id === pending.stepId && s.from === pending.from && s.to === pending.to);
      if (known === undefined) {
        throw new StoreVersionRefusedError(`interrupted migration ${pending.stepId} is unknown to this build`);
      }
      if (marker.data.major === pending.from) {
        validateChain(steps, pending.from, target);
        await known.apply({ store });
        try {
          await store.write(STORE_VERSION_PATH, { major: pending.to, minor: 0 }, { expectedGeneration: marker.generation });
        } catch (error: unknown) {
          if (error instanceof RecordGenerationConflictError) await undoLeakedApply(pending);
          throw error;
        }
        migratedFrom ??= pending.from;
      } else if (marker.data.major !== pending.to) {
        throw new StoreVersionRefusedError("the version marker disagrees with the interrupted migration");
      }
      await store.write(
        STORE_JOURNAL_PATH,
        { ...pending, phase: "committed" },
        { expectedGeneration: journal.generation },
      );
      return "again";
    }

    if (
      journal.status === "ok"
      && journal.data.phase === "rolled-back"
      && marker.data.major === journal.data.to
    ) {
      throw new StoreVersionRefusedError("a rollback is in progress; retry once it completes");
    }

    if (
      journal.status === "ok"
      && journal.data.phase === "rolled-back"
      && marker.data.major < target
      && options.resumeAfterRollback !== true
    ) {
      throw new StoreVersionRefusedError(
        "the last migration was rolled back; open with resumeAfterRollback to migrate forward again",
      );
    }

    if (marker.data.major < target) {
      validateChain(steps, marker.data.major, target);
      const step = steps.find((s) => s.from === marker.data.major);
      if (step === undefined) throw new StoreVersionRefusedError("migration chain is incomplete");
      const backups: Backup[] = [];
      for (const record of step.records) {
        const read = await store.read(record, (_v): _v is unknown => true, { failClosedOnQuarantine: true });
        if (read.status === "quarantined") {
          throw new StoreVersionRefusedError(`record ${record} is quarantined; refusing to migrate over it`);
        }
        backups.push(
          read.status === "ok"
            ? { path: record, generation: read.generation, data: read.data }
            : { path: record, generation: 0, data: null },
        );
      }
      const begun: Journal = { phase: "begun", from: step.from, to: step.to, stepId: step.id, backups };
      await store.write(STORE_JOURNAL_PATH, begun, {
        expectedGeneration: journal.status === "ok" ? journal.generation : 0,
      });
      return "again";
    }

    if (options.identityVersion !== undefined) await assertIdentityVersion(store, options.identityVersion);
    return migratedFrom === undefined
      ? { status: "current", major: marker.data.major }
      : { status: "migrated", from: migratedFrom, major: marker.data.major };
  }
}

/**
 * Revert the last journaled migration step: restore each backed-up record (removing
 * the ones that did not exist), move the marker back to `from`, and journal
 * `rolled-back`, after first journaling `rolling-back` so opens refuse during the restore.
 * Every stage is idempotent; a crash part-way is finished by a rollback retry. Writes made to restored records after the
 * step committed are lost, so this is an explicit operator action.
 */
export async function rollbackManagedStore(options: {
  readonly store: RecordStore;
  readonly steps: readonly MigrationStep[];
}): Promise<RollbackResult> {
  const { store, steps } = options;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      const outcome = await rollbackOnce();
      if (outcome === "again") continue;
      return outcome;
    } catch (error: unknown) {
      if (error instanceof RecordGenerationConflictError) continue;
      throw error;
    }
  }
  throw new StoreVersionRefusedError("the store kept changing under a concurrent writer during rollback");

  async function rollbackOnce(): Promise<RollbackResult | "again"> {
    const marker = await store.read(STORE_VERSION_PATH, isMarker, { failClosedOnQuarantine: true });
    if (marker.status === "quarantined") throw new StoreVersionRefusedError("the version marker is malformed or quarantined");
    const journal = await store.read(STORE_JOURNAL_PATH, isJournal, { failClosedOnQuarantine: true });
    if (journal.status === "quarantined") throw new StoreVersionRefusedError("the migration journal is malformed or quarantined");
    if (marker.status === "absent" || journal.status === "absent") {
      throw new StoreVersionRefusedError("there is no migration to roll back");
    }
    const entry = journal.data;
    // A journal already rolled-back with the marker still at `to` is a rollback caught
    // between its two writes: finish it rather than report it done.
    const unfinished = entry.phase === "rolling-back"
      || (entry.phase === "rolled-back" && marker.data.major === entry.to);
    if (entry.phase === "rolled-back" && !unfinished) return { status: "already-rolled-back", from: entry.from };
    const known = steps.find((s) => s.id === entry.stepId && s.from === entry.from && s.to === entry.to);
    if (known === undefined) {
      throw new StoreVersionRefusedError(`migration ${entry.stepId} is unknown to this build and cannot be rolled back`);
    }
    if (marker.data.major !== entry.from && marker.data.major !== entry.to) {
      throw new StoreVersionRefusedError("the version marker disagrees with the journaled migration");
    }
    // Fence the restore phase: journal `rolling-back` first, so an open refuses while
    // records are being restored and a crash here is finished by a retry.
    if (entry.phase === "begun" || entry.phase === "committed") {
      await store.write(STORE_JOURNAL_PATH, { ...entry, phase: "rolling-back" }, { expectedGeneration: journal.generation });
      return "again";
    }
    await restoreBackups(store, entry.backups);
    // Journal first, then the marker, each compare-and-set. Once the journal says
    // rolled-back, an opener that sees the marker still at `to` refuses, so it cannot
    // migrate forward in the gap. A stale opener's marker write moves the marker
    // generation, which fails ours and retries; the retry sees the unfinished rollback,
    // restores the records again and completes. Always rewrite the marker at its read
    // generation, even when it already equals `from`, to fence an opener that read it
    // before rollback began.
    if (entry.phase === "rolling-back") {
      await store.write(STORE_JOURNAL_PATH, { ...entry, phase: "rolled-back" }, { expectedGeneration: journal.generation });
    }
    await store.write(STORE_VERSION_PATH, { major: entry.from, minor: 0 }, { expectedGeneration: marker.generation });
    return { status: "rolled-back", from: entry.from };
  }
}
