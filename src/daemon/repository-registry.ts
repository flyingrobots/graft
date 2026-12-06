import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Durable repository registry (B1' T8, ADR 0001 sections 4.1 and 4.2).
 *
 * Identity is a registration id stored inside the repository's git common
 * directory, never the path. Aliases, subdirectories and linked worktrees
 * share the common directory; a relocated repository carries its id with it;
 * an independent clone has its own common directory and so its own id.
 */

export class RegistryCorruptError extends Error {}
export class RegistryNamespaceCollisionError extends Error {}

export interface RegistryEntry {
  readonly repositoryId: string;
  readonly namespace: string;
  readonly commonDir: string;
}

export interface RepositoryRegistryOptions {
  readonly stateDir: string;
  /**
   * Recovery policy: a repository deleted and re-created at the same path
   * carries a new id. The old entry is replaced (new id, new namespace) and
   * this callback reports it.
   */
  readonly onReplace?: (replaced: RegistryEntry, by: RegistryEntry) => void;
  /** How long to wait for the writer lock; default 30 s. */
  readonly lockWaitMs?: number;
}

const REGISTRY_FILE = "repository-registry.json";
const LOCK_FILE = "repository-registry.lock";
const ID_FILE = "graft-registration-id";
const FORMAT = "graft.repository-registry/1";
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCK_WAIT_MS = 30_000;
const STALE_LOCK_MS = 60_000;

function holderIsDead(lock: string): boolean {
  let pid: number;
  try {
    pid = Number.parseInt(fs.readFileSync(lock, "utf-8").trim(), 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function resolveCommonDir(target: string): string {
  let out: string;
  try {
    out = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: target,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new Error(`Not inside a git repository: ${target}`);
  }
  return fs.realpathSync.native(path.resolve(target, out));
}

function readId(commonDir: string): string | null {
  try {
    const id = fs.readFileSync(path.join(commonDir, ID_FILE), "utf-8").trim();
    if (!ID_PATTERN.test(id)) {
      throw new RegistryCorruptError(`Malformed registration id in ${commonDir}`);
    }
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function ensureId(commonDir: string): string {
  const existing = readId(commonDir);
  if (existing !== null) return existing;
  try {
    fs.writeFileSync(path.join(commonDir, ID_FILE), `${randomUUID()}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const id = readId(commonDir);
  if (id === null) throw new RegistryCorruptError(`Registration id vanished in ${commonDir}`);
  return id;
}

function parseEntries(raw: string): RegistryEntry[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new RegistryCorruptError("Repository registry is not valid JSON");
  }
  const record = data as { format?: unknown; entries?: unknown } | null;
  if (record === null || typeof record !== "object" || record.format !== FORMAT || !Array.isArray(record.entries)) {
    throw new RegistryCorruptError("Repository registry has an unknown format");
  }
  const seenIds = new Set<string>();
  const seenNamespaces = new Set<string>();
  return record.entries.map((item: unknown) => {
    const e = item as Partial<RegistryEntry> | null;
    if (
      e === null || typeof e !== "object" ||
      typeof e.repositoryId !== "string" || !ID_PATTERN.test(e.repositoryId) ||
      e.namespace !== `ns-${e.repositoryId}` ||
      typeof e.commonDir !== "string" || !path.isAbsolute(e.commonDir) ||
      seenIds.has(e.repositoryId) || seenNamespaces.has(e.namespace)
    ) {
      throw new RegistryCorruptError("Repository registry has an invalid entry");
    }
    seenIds.add(e.repositoryId);
    seenNamespaces.add(e.namespace);
    return { repositoryId: e.repositoryId, namespace: e.namespace, commonDir: e.commonDir };
  });
}

export class RepositoryRegistry {
  private readonly stateDir: string;
  private readonly onReplace: RepositoryRegistryOptions["onReplace"];
  private readonly lockWaitMs: number;

  constructor(options: RepositoryRegistryOptions) {
    this.stateDir = options.stateDir;
    this.onReplace = options.onReplace;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  }

  list(): readonly RegistryEntry[] {
    return this.read();
  }

  lookup(target: string): RegistryEntry | null {
    const entries = this.read();
    const commonDir = resolveCommonDir(target);
    const id = readId(commonDir);
    if (id === null) return null;
    const known = entries.find((e) => e.repositoryId === id);
    if (known === undefined) return null;
    if (known.commonDir !== commonDir && this.stillCarriesId(known.commonDir, id)) {
      throw new RegistryNamespaceCollisionError(
        `${commonDir} carries the id of ${known.commonDir}, which still exists; refusing to share a namespace`,
      );
    }
    return known;
  }

  register(target: string): RegistryEntry {
    const commonDir = resolveCommonDir(target);
    return this.withLock(() => {
      let entries = this.read();
      const id = ensureId(commonDir);
      const stale = entries.find((e) => e.commonDir === commonDir && e.repositoryId !== id);
      if (stale !== undefined) entries = entries.filter((e) => e !== stale);
      const known = entries.find((e) => e.repositoryId === id);
      if (known === undefined) {
        const entry: RegistryEntry = { repositoryId: id, namespace: `ns-${id}`, commonDir };
        this.write([...entries, entry]);
        if (stale !== undefined) this.onReplace?.(stale, entry);
        return entry;
      }
      if (known.commonDir === commonDir) return known;
      if (this.stillCarriesId(known.commonDir, id)) {
        throw new RegistryNamespaceCollisionError(
          `${commonDir} carries the id of ${known.commonDir}, which still exists; refusing to share a namespace`,
        );
      }
      const relocated: RegistryEntry = { ...known, commonDir };
      this.write(entries.map((e) => (e.repositoryId === id ? relocated : e)));
      if (stale !== undefined) this.onReplace?.(stale, relocated);
      return relocated;
    });
  }

  private stillCarriesId(commonDir: string, id: string): boolean {
    try {
      return readId(fs.realpathSync.native(commonDir)) === id;
    } catch {
      return false;
    }
  }

  private read(): RegistryEntry[] {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(this.stateDir, REGISTRY_FILE), "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return parseEntries(raw);
  }

  private write(entries: readonly RegistryEntry[]): void {
    const file = path.join(this.stateDir, REGISTRY_FILE);
    const tmp = `${file}.${String(process.pid)}.tmp`;
    try {
      const fd = fs.openSync(tmp, "w");
      try {
        fs.writeFileSync(fd, `${JSON.stringify({ format: FORMAT, entries }, null, 2)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    try {
      const dirFd = fs.openSync(this.stateDir, "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // directory fsync is unsupported on some platforms; the rename already happened
    }
  }

  /**
   * Atomically move a stale lock out of the way. The rename moves exactly one
   * inode; if it turns out not to be the one judged stale (another waiter
   * already replaced it), it is a live lock and is put back.
   */
  private breakStaleLock(lock: string): void {
    let judged: fs.Stats;
    try {
      judged = fs.statSync(lock);
      if (!(Date.now() - judged.mtimeMs > STALE_LOCK_MS || holderIsDead(lock))) return;
    } catch {
      return;
    }
    const grave = `${lock}.stale.${String(process.pid)}.${randomUUID()}`;
    try {
      fs.renameSync(lock, grave);
    } catch {
      return;
    }
    try {
      if (fs.statSync(grave).ino !== judged.ino) {
        try {
          fs.linkSync(grave, lock);
        } catch {
          // someone else already took the lock; nothing safe to restore
        }
      }
    } finally {
      fs.rmSync(grave, { force: true });
    }
  }

  private withLock<T>(body: () => T): T {
    fs.mkdirSync(this.stateDir, { recursive: true });
    const lock = path.join(this.stateDir, LOCK_FILE);
    const deadline = Date.now() + this.lockWaitMs;
    for (;;) {
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        this.breakStaleLock(lock);
        if (Date.now() > deadline) throw new Error("Timed out waiting for the repository registry lock", { cause: error });
        sleep(10);
      }
    }
    try {
      return body();
    } finally {
      try {
        if (fs.readFileSync(lock, "utf-8").trim() === String(process.pid)) fs.rmSync(lock, { force: true });
      } catch {
        // already gone
      }
    }
  }
}
