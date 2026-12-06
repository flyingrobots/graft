import * as crypto from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";

const RECORD_SCHEMA_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 5;

export type RecordReadResult<T> =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly generation: number; readonly data: T }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface RecordStoreHooks {
  /** Test seam: runs after the temp file is durable and before it replaces the record. */
  readonly beforeRename?: (() => void | Promise<void>) | undefined;
  /** Test seam: runs after a stale lock was observed and before it is moved aside. */
  readonly beforeTakeover?: (() => void | Promise<void>) | undefined;
}

export interface RecordStoreOptions {
  readonly root: string;
  readonly staleLockMs?: number | undefined;
  readonly lockWaitMs?: number | undefined;
  readonly hooks?: RecordStoreHooks | undefined;
}

export interface RecordStore {
  read<T>(relPath: string, guard: (value: unknown) => value is T): Promise<RecordReadResult<T>>;
  write(
    relPath: string,
    data: unknown,
    options: { readonly expectedGeneration: number },
  ): Promise<{ readonly generation: number }>;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  async function readLockToken(target: string): Promise<string | undefined> {
    try {
      return await fsp.readFile(target, "utf8");
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  /**
   * Move the lock at lockPath aside atomically, then confirm it is the lock we
   * meant (by owner token). If we moved someone else's live lock, put it back.
   */
  async function removeLockIfOwnedBy(lockPath: string, token: string): Promise<boolean> {
    const grave = `${lockPath}.grave.${crypto.randomUUID()}`;
    try {
      await fsp.rename(lockPath, grave);
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return false;
      throw error;
    }
    const moved = await readLockToken(grave);
    if (moved !== token) {
      try {
        await fsp.link(grave, lockPath);
      } catch {
        // A newer lock already exists; the moved one is superseded.
      }
    }
    await fsp.rm(grave, { force: true });
    return moved === token;
  }

  async function acquireLock(lockPath: string): Promise<string> {
    const deadline = Date.now() + lockWaitMs;
    const token = crypto.randomUUID();
    for (;;) {
      // Create the lock with its owner token already inside it (link is atomic).
      const staging = `${lockPath}.${crypto.randomUUID()}.own`;
      await fsp.writeFile(staging, token, { flag: "wx", mode: PRIVATE_FILE_MODE });
      try {
        await fsp.link(staging, lockPath);
        return token;
      } catch (error: unknown) {
        if (!hasErrorCode(error, "EEXIST")) throw error;
      } finally {
        await fsp.rm(staging, { force: true });
      }
      try {
        const stat = await fsp.lstat(lockPath);
        if (Date.now() - stat.mtimeMs > staleLockMs) {
          const observed = await readLockToken(lockPath);
          if (observed !== undefined) {
            await options.hooks?.beforeTakeover?.();
            await removeLockIfOwnedBy(lockPath, observed);
          }
          continue;
        }
      } catch (error: unknown) {
        if (hasErrorCode(error, "ENOENT")) continue;
        throw error;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for record lock: ${lockPath}`);
      }
      await sleep(LOCK_RETRY_MS);
    }
  }

  async function withLock<R>(file: string, body: () => Promise<R>): Promise<R> {
    const lockPath = `${file}.lock`;
    const token = await acquireLock(lockPath);
    try {
      return await body();
    } finally {
      // Only remove the lock if it is still ours; a takeover after staleLockMs
      // must not be undone by the slow original holder.
      await removeLockIfOwnedBy(lockPath, token);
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

  return {
    async read<T>(relPath: string, guard: (value: unknown) => value is T): Promise<RecordReadResult<T>> {
      const { file } = resolveRecord(relPath);
      const first = await inspect(file, guard);
      if (first.status !== "invalid") return first;
      // Quarantine only under the record lock and only after re-validating, so a
      // writer that replaced the bad bytes is never moved aside.
      return withLock(file, async () => {
        const again = await inspect(file, guard);
        if (again.status !== "invalid") return again;
        return quarantine(file, again.reason);
      });
    },

    async write(relPath, data, { expectedGeneration }) {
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
