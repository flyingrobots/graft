import * as crypto from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createOwnerTokenLock } from "./owner-token-lock.js";

const RECORD_SCHEMA_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 10_000;

export type RecordReadResult<T> =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly generation: number; readonly data: T }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface RecordReadOptions {
  readonly failClosedOnQuarantine?: boolean | undefined;
  /** Default true. False makes the read side-effect free (for read-only inspection). */
  readonly quarantine?: boolean | undefined;
}

export interface RecordStoreHooks {
  /** Test seam: runs after the temp file is durable and before it replaces the record. */
  readonly beforeRename?: (() => void | Promise<void>) | undefined;
  /** Test seam: runs after a stale lock was observed and before it is replaced. */
  readonly beforeTakeover?: (() => void | Promise<void>) | undefined;
}

export interface RecordStoreOptions {
  readonly root: string;
  readonly staleLockMs?: number | undefined;
  readonly lockWaitMs?: number | undefined;
  readonly hooks?: RecordStoreHooks | undefined;
}

/** Passed to a `withLock` body, which may outlive the lock: the lock goes stale after `staleLockMs`. */
export interface LockHold {
  /** Confirm the lock is still held and make it fresh again; false means it is lost and the body must stop. */
  renew(): Promise<boolean>;
}

export interface RecordStore {
  /**
   * With `failClosedOnQuarantine`, a missing record that has a quarantine sibling
   * reads as `quarantined` rather than `absent`.
   * With `quarantine: false` the read never locks or moves anything: an invalid
   * record reads as `quarantined` with `quarantinePath` set to the record itself.
   */
  read<T>(
    relPath: string,
    guard: (value: unknown) => value is T,
    options?: RecordReadOptions,
  ): Promise<RecordReadResult<T>>;
  /** Path of a `<name>.quarantine.*` sibling of the record, if any exists. */
  findQuarantine(relPath: string): Promise<string | undefined>;
  write(
    relPath: string,
    data: unknown,
    options: { readonly expectedGeneration: number; readonly failClosedOnQuarantine?: boolean },
  ): Promise<{ readonly generation: number }>;
  /** Names of the entries in a store directory; an absent directory is empty. */
  listNames(relDir: string): Promise<readonly string[]>;
  /**
   * Delete a record under its lock if it is at `expectedGeneration` (0 means "expected absent").
   * The generation restarts at 1 if the record is written again, so only restore-style
   * callers that own the record's lifecycle should remove. With `expectedDigest` the
   * record's `recordDigest` must also match under the lock, so a record recreated at
   * the same generation with other data is refused, not deleted. An invalid record is
   * then refused in place; without a digest it is quarantined, as on any other write.
   */
  remove(
    relPath: string,
    options: { readonly expectedGeneration: number; readonly expectedDigest?: string | undefined },
  ): Promise<{ readonly status: "removed" | "absent" }>;
  /**
   * Run `body` while holding the owner-token lock of `relPath` (the same lock its
   * writes take). Not reentrant: `body` must not write `relPath` itself.
   */
  withLock<R>(relPath: string, body: (hold: LockHold) => Promise<R>): Promise<R>;
  /** Move a record aside under its lock, keeping the bytes. Absent records report absent. */
  quarantine(relPath: string, reason: string): Promise<RecordReadResult<never>>;
}

/** A write was refused because the record is missing and a quarantined copy exists. */
export class RecordQuarantinedError extends Error {
  public constructor(public readonly relPath: string, public readonly quarantinePath: string) {
    super(`Refusing to recreate ${relPath} while a quarantined copy exists at ${quarantinePath}`);
    this.name = "RecordQuarantinedError";
  }
}

export class RecordGenerationConflictError extends Error {
  public constructor(
    public readonly relPath: string,
    public readonly expectedGeneration: number,
    public readonly actualGeneration: number,
  ) {
    super(
      `Record generation conflict for ${relPath}: expected ${String(expectedGeneration)}, found ${String(actualGeneration)}`,
    );
    this.name = "RecordGenerationConflictError";
  }
}

/** A guarded remove found the record at the expected generation but holding other data. */
export class RecordDigestConflictError extends Error {
  public constructor(public readonly relPath: string) {
    super(`Record digest conflict for ${relPath}: the record holds other data`);
    this.name = "RecordDigestConflictError";
  }
}

/** Content digest of a record's data, as `read` returns it; stable for unchanged bytes. */
export function recordDigest(data: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify({ data })).digest("hex");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOwned(stat: { readonly uid: number }, target: string): void {
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(`Refusing to use record storage not owned by the current user: ${target}`);
  }
}

async function ensurePrivateDir(dir: string): Promise<void> {
  try {
    await fsp.mkdir(dir, { mode: PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
  }
  const stat = await fsp.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use unsafe record storage directory: ${dir}`);
  }
  assertOwned(stat, dir);
  if (process.platform !== "win32") {
    await fsp.chmod(dir, PRIVATE_DIR_MODE);
  }
}

/**
 * Whether the directory `parts` below `root` exists. Every component is checked, the root
 * included, so nothing is read, listed or deleted through a symlinked directory. A path can
 * still be swapped after the check: Node has no openat-style calls to close that gap.
 */
export async function managedDirectoryExists(root: string, parts: readonly string[]): Promise<boolean> {
  let current = root;
  for (const part of ["", ...parts]) {
    current = path.join(current, part);
    let stat;
    try {
      stat = await fsp.lstat(current);
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return false;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to use unsafe record storage directory: ${current}`);
    }
    assertOwned(stat, current);
  }
  return true;
}

async function fsyncDirectory(dir: string): Promise<void> {
  let handle;
  try {
    handle = await fsp.open(dir, "r");
    await handle.sync();
  } catch {
    // Some platforms cannot open or sync a directory; the rename already happened.
  } finally {
    await handle?.close();
  }
}

export function createRecordStore(options: RecordStoreOptions): RecordStore {
  const root = path.resolve(options.root);
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;

  function resolveRecord(relPath: string): { readonly file: string; readonly parts: readonly string[] } {
    const parts = relPath.split("/");
    if (
      relPath.length === 0
      || path.isAbsolute(relPath)
      || parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))
    ) {
      throw new Error(`Refusing unsafe record path outside the store: ${relPath}`);
    }
    return { file: path.join(root, ...parts), parts };
  }

  async function ensureParents(file: string, parts: readonly string[]): Promise<void> {
    await ensurePrivateDir(root);
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      await ensurePrivateDir(current);
    }
    if (path.dirname(file) !== current) {
      throw new Error(`Refusing unsafe record path outside the store: ${file}`);
    }
  }

  async function quarantine(file: string, reason: string): Promise<RecordReadResult<never>> {
    const quarantinePath = path.join(
      path.dirname(file),
      `${path.basename(file)}.quarantine.${String(Date.now())}.${crypto.randomUUID()}`,
    );
    try {
      await fsp.rename(file, quarantinePath);
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return { status: "absent" };
      throw error;
    }
    // Make the rename durable so a crash cannot resurrect the bad record.
    await fsyncDirectory(path.dirname(file));
    return { status: "quarantined", quarantinePath, reason };
  }

  type Inspection<T> =
    | { readonly status: "absent" }
    | { readonly status: "ok"; readonly generation: number; readonly data: T }
    | { readonly status: "invalid"; readonly reason: string };

  async function inspect<T>(file: string, guard: (value: unknown) => value is T): Promise<Inspection<T>> {
    let stat;
    try {
      stat = await fsp.lstat(file);
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return { status: "absent" };
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: "invalid", reason: "unsafe file type" };
    }
    assertOwned(stat, file);
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw new Error(`Refusing to use non-private record file: ${file}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fsp.readFile(file, "utf8"));
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return { status: "absent" };
      if (error instanceof SyntaxError) return { status: "invalid", reason: "invalid JSON" };
      throw error;
    }
    if (
      !isRecord(parsed)
      || parsed["schemaVersion"] !== RECORD_SCHEMA_VERSION
      || typeof parsed["generation"] !== "number"
      || !Number.isSafeInteger(parsed["generation"])
      || parsed["generation"] < 1
      || !("data" in parsed)
    ) {
      return { status: "invalid", reason: "unsupported record envelope" };
    }
    const data = parsed["data"];
    if (!guard(data)) {
      return { status: "invalid", reason: "record data failed validation" };
    }
    return { status: "ok", generation: parsed["generation"], data };
  }

  const lock = createOwnerTokenLock({
    staleLockMs,
    lockWaitMs,
    beforeTakeover: () => options.hooks?.beforeTakeover?.(),
  });

  async function withLock<R>(file: string, body: (hold: LockHold) => Promise<R>): Promise<R> {
    const lockPath = `${file}.lock`;
    const token = await lock.acquire(lockPath);
    try {
      return await body({ renew: () => lock.renew(lockPath, token) });
    } finally {
      // Only remove the lock if it is still ours; a takeover after staleLockMs
      // must not be undone by the slow original holder.
      await lock.release(lockPath, token);
    }
  }

  async function removeOrphanTemps(file: string): Promise<void> {
    const dir = path.dirname(file);
    const prefix = `.${path.basename(file)}.`;
    for (const name of await fsp.readdir(dir)) {
      if (name.startsWith(prefix) && name.endsWith(".tmp")) {
        await fsp.rm(path.join(dir, name), { force: true });
      }
    }
  }

  async function quarantineSibling(file: string): Promise<string | undefined> {
    const prefix = `${path.basename(file)}.quarantine.`;
    let names: string[];
    try {
      names = await fsp.readdir(path.dirname(file));
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return undefined;
      throw error;
    }
    const found = names.filter((n) => n.startsWith(prefix)).sort()[0];
    return found === undefined ? undefined : path.join(path.dirname(file), found);
  }

  return {
    async read<T>(
      relPath: string,
      guard: (value: unknown) => value is T,
      readOptions?: RecordReadOptions,
    ): Promise<RecordReadResult<T>> {
      const { file, parts } = resolveRecord(relPath);
      // Nothing under an absent directory, a quarantine sibling included, can exist.
      if (!(await managedDirectoryExists(root, parts.slice(0, -1)))) return { status: "absent" };
      const settle = async (result: RecordReadResult<T>): Promise<RecordReadResult<T>> => {
        if (result.status !== "absent" || readOptions?.failClosedOnQuarantine !== true) return result;
        const sibling = await quarantineSibling(file);
        return sibling === undefined
          ? result
          : { status: "quarantined", quarantinePath: sibling, reason: "record missing with a quarantined copy" };
      };
      const first = await inspect(file, guard);
      if (first.status !== "invalid") return settle(first);
      if (readOptions?.quarantine === false) return { status: "quarantined", quarantinePath: file, reason: first.reason };
      // Quarantine only under the record lock and only after re-validating, so a
      // writer that replaced the bad bytes is never moved aside.
      return settle(await withLock(file, async () => {
        const again = await inspect(file, guard);
        if (again.status !== "invalid") return again;
        return quarantine(file, again.reason);
      }));
    },

    async withLock(relPath, body) {
      const { file, parts } = resolveRecord(relPath);
      await ensureParents(file, parts);
      return withLock(file, body);
    },

    async findQuarantine(relPath) {
      const { file, parts } = resolveRecord(relPath);
      return (await managedDirectoryExists(root, parts.slice(0, -1))) ? quarantineSibling(file) : undefined;
    },

    async listNames(relDir: string): Promise<readonly string[]> {
      const { file, parts } = resolveRecord(relDir);
      if (!(await managedDirectoryExists(root, parts))) return [];
      try {
        return await fsp.readdir(file);
      } catch (error: unknown) {
        if (hasErrorCode(error, "ENOENT")) return [];
        throw error;
      }
    },

    async quarantine(relPath: string, reason: string): Promise<RecordReadResult<never>> {
      const { file, parts } = resolveRecord(relPath);
      await managedDirectoryExists(root, parts.slice(0, -1));
      try {
        await fsp.lstat(file);
      } catch (error: unknown) {
        if (hasErrorCode(error, "ENOENT")) return { status: "absent" };
        throw error;
      }
      return withLock(file, () => quarantine(file, reason));
    },

    async remove(relPath, { expectedGeneration, expectedDigest }) {
      const { file, parts } = resolveRecord(relPath);
      await managedDirectoryExists(root, parts.slice(0, -1));
      try {
        await fsp.lstat(file);
      } catch (error: unknown) {
        if (hasErrorCode(error, "ENOENT")) {
          if (expectedGeneration !== 0) throw new RecordGenerationConflictError(relPath, expectedGeneration, 0);
          return { status: "absent" };
        }
        throw error;
      }
      return withLock(file, async () => {
        // The lock may have been waited for, so the directories are checked again.
        await managedDirectoryExists(root, parts.slice(0, -1));
        let current = await inspect(file, (_value): _value is unknown => true);
        if (current.status === "invalid") {
          // These are not the reviewed bytes, so a digest-guarded caller may not move them either.
          if (expectedDigest !== undefined) throw new RecordDigestConflictError(relPath);
          await quarantine(file, current.reason);
          current = { status: "absent" };
        }
        const actual = current.status === "ok" ? current.generation : 0;
        if (actual !== expectedGeneration) {
          throw new RecordGenerationConflictError(relPath, expectedGeneration, actual);
        }
        if (current.status === "absent") return { status: "absent" as const };
        if (expectedDigest !== undefined && recordDigest(current.data) !== expectedDigest) {
          throw new RecordDigestConflictError(relPath);
        }
        await fsp.rm(file);
        await fsyncDirectory(path.dirname(file));
        return { status: "removed" as const };
      });
    },

    async write(relPath, data, { expectedGeneration, failClosedOnQuarantine }) {
      const { file, parts } = resolveRecord(relPath);
      const body = JSON.stringify(data) as string | undefined;
      if (body === undefined || !isDeepStrictEqual(JSON.parse(body), data)) {
        throw new Error(`Refusing to write data that does not survive a JSON round trip: ${relPath}`);
      }
      await ensureParents(file, parts);
      return withLock(file, async () => {
        // Only the lock holder writes this record, so any temp file is an orphan.
        await removeOrphanTemps(file);
        let current = await inspect(file, (_value): _value is unknown => true);
        if (current.status === "invalid") {
          await quarantine(file, current.reason);
          current = { status: "absent" };
        }
        if (failClosedOnQuarantine === true && current.status === "absent") {
          const sibling = await quarantineSibling(file);
          if (sibling !== undefined) throw new RecordQuarantinedError(relPath, sibling);
        }
        const actual = current.status === "ok" ? current.generation : 0;
        if (actual !== expectedGeneration) {
          throw new RecordGenerationConflictError(relPath, expectedGeneration, actual);
        }
        const generation = actual + 1;
        const tmp = path.join(
          path.dirname(file),
          `.${path.basename(file)}.${String(process.pid)}.${crypto.randomUUID()}.tmp`,
        );
        const handle = await fsp.open(tmp, "wx", PRIVATE_FILE_MODE);
        try {
          await handle.writeFile(
            `${JSON.stringify({ schemaVersion: RECORD_SCHEMA_VERSION, generation, data }, null, 2)}\n`,
            "utf8",
          );
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await options.hooks?.beforeRename?.();
          await fsp.rename(tmp, file);
        } catch (error: unknown) {
          await fsp.rm(tmp, { force: true });
          throw error;
        }
        await fsyncDirectory(path.dirname(file));
        return { generation };
      });
    },
  };
}
