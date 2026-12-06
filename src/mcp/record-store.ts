import * as crypto from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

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
    return { status: "quarantined", quarantinePath, reason };
  }

  async function readFile<T>(file: string, guard: (value: unknown) => value is T): Promise<RecordReadResult<T>> {
    let stat;
    try {
      stat = await fsp.lstat(file);
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return { status: "absent" };
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return quarantine(file, "unsafe file type");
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
      if (error instanceof SyntaxError) return quarantine(file, "invalid JSON");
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
      return quarantine(file, "unsupported record envelope");
    }
    const data = parsed["data"];
    if (!guard(data)) {
      return quarantine(file, "record data failed validation");
    }
    return { status: "ok", generation: parsed["generation"], data };
  }

  async function acquireLock(lockDir: string): Promise<void> {
    const deadline = Date.now() + lockWaitMs;
    for (;;) {
      try {
        await fsp.mkdir(lockDir, { mode: PRIVATE_DIR_MODE });
        return;
      } catch (error: unknown) {
        if (!hasErrorCode(error, "EEXIST")) throw error;
      }
      try {
        const stat = await fsp.lstat(lockDir);
        if (Date.now() - stat.mtimeMs > staleLockMs) {
          // Move exactly one inode aside, then delete it; a racing waiter that
          // already replaced the lock simply wins the next mkdir.
          const grave = `${lockDir}.stale.${crypto.randomUUID()}`;
          await fsp.rename(lockDir, grave);
          await fsp.rm(grave, { recursive: true, force: true });
          continue;
        }
      } catch (error: unknown) {
        if (hasErrorCode(error, "ENOENT")) continue;
        throw error;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for record lock: ${lockDir}`);
      }
      await sleep(LOCK_RETRY_MS);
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
      return readFile(file, guard);
    },

    async write(relPath, data, { expectedGeneration }) {
      const { file, parts } = resolveRecord(relPath);
      await ensureParents(file, parts);
      const lockDir = `${file}.lock`;
      await acquireLock(lockDir);
      try {
        // Only the lock holder writes this record, so any temp file is an orphan.
        await removeOrphanTemps(file);
        const current = await readFile(file, (_value): _value is unknown => true);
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
      } finally {
        await fsp.rm(lockDir, { recursive: true, force: true });
      }
    },
  };
}
