import type { RecordStore } from "./record-store.js";
import { RecordGenerationConflictError } from "./record-store.js";

/** The store format major this build writes and understands. */
export const STORE_FORMAT_MAJOR = 1;

const VERSION_PATH = "store/version.json";
const JOURNAL_PATH = "store/migration-journal.json";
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
}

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

interface VersionMarker {
  readonly major: number;
  readonly minor: number;
}

interface Backup {
  readonly path: string;
  readonly generation: number;
  readonly data: unknown;
}

interface Journal {
  readonly phase: "begun" | "committed";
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

function isMarker(value: unknown): value is VersionMarker {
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

function isJournal(value: unknown): value is Journal {
  return isObject(value)
    && onlyKeys(value, ["phase", "from", "to", "stepId", "backups"])
    && (value["phase"] === "begun" || value["phase"] === "committed")
    && isMajor(value["from"])
    && isMajor(value["to"])
    && typeof value["stepId"] === "string"
    && Array.isArray(value["backups"])
    && value["backups"].every(isBackup);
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

  async function settle(): Promise<OpenManagedStoreResult | "again"> {
    const marker = await store.read(VERSION_PATH, isMarker, { failClosedOnQuarantine: true });
    if (marker.status === "quarantined") {
      throw new StoreVersionRefusedError("the version marker is malformed or quarantined");
    }
    const journal = await store.read(JOURNAL_PATH, isJournal, { failClosedOnQuarantine: true });
    if (journal.status === "quarantined") {
      throw new StoreVersionRefusedError("the migration journal is malformed or quarantined");
    }

    if (marker.status === "absent") {
      if (journal.status !== "absent") {
        throw new StoreVersionRefusedError("a migration journal exists without a version marker");
      }
      await store.write(VERSION_PATH, { major: target, minor: 0 }, { expectedGeneration: 0 });
      return { status: "current", major: target };
    }
    if (marker.data.major > target) {
      throw new StoreVersionRefusedError(
        `store major ${String(marker.data.major)} is newer than supported major ${String(target)}`,
      );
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
        await store.write(VERSION_PATH, { major: pending.to, minor: 0 }, { expectedGeneration: marker.generation });
        migratedFrom ??= pending.from;
      } else if (marker.data.major !== pending.to) {
        throw new StoreVersionRefusedError("the version marker disagrees with the interrupted migration");
      }
      await store.write(
        JOURNAL_PATH,
        { ...pending, phase: "committed" },
        { expectedGeneration: journal.generation },
      );
      return "again";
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
      await store.write(JOURNAL_PATH, begun, {
        expectedGeneration: journal.status === "ok" ? journal.generation : 0,
      });
      return "again";
    }

    return migratedFrom === undefined
      ? { status: "current", major: marker.data.major }
      : { status: "migrated", from: migratedFrom, major: marker.data.major };
  }
}
