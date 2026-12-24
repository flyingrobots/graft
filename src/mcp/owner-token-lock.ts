import * as crypto from "node:crypto";
import * as fsp from "node:fs/promises";

/**
 * Owner-token file lock.
 *
 * Invariant: while a lock is live, lockPath is never empty and never vacated by
 * a contender. Every transition is one atomic step on lockPath:
 *
 * - acquire: link(stagingFileHoldingToken, lockPath); fails with EEXIST if held.
 * - stale takeover (age past staleLockMs): write a new unique token file, then
 *   rename(newTokenFile, lockPath), which atomically replaces the stale lock
 *   (after claiming that stale token, see below). Re-read lockPath afterwards; a token that is not ours means another
 *   contender won, so back off and retry. lockPath is never unlinked or renamed
 *   away by a contender.
 * - release: read the token; unlink only if it is ours.
 *
 * Accepted limits: (1) release reads then unlinks, so a takeover landing in
 * that gap loses its lock; that needs a holder already past staleLockMs.
 * (2) Takeover of one stale token is claimed by an exclusive link named for
 * that token, so two contenders cannot both replace the same stale lock. A
 * (3) A holder suspended between renewing and acting can still act on a lost
 * lock; no file lock can prevent that. A takeover claim left by a crashed contender blocks that token until swept (one more
 * staleLockMs).
 */

const PRIVATE_FILE_MODE = 0o600;
const LOCK_RETRY_MS = 5;
const STAGING_SUFFIX = ".own";

export interface OwnerTokenLockOptions {
  readonly staleLockMs: number;
  readonly lockWaitMs: number;
  /** Test seam: runs after a stale lock was observed and before it is replaced. */
  readonly beforeTakeover?: (() => void | Promise<void>) | undefined;
  /** Test seam: runs after the pre-claim check, before the takeover claim is made. */
  readonly beforeClaim?: (() => void | Promise<void>) | undefined;
  /** Test seam: runs after the takeover claim is made, before the rename. */
  readonly afterClaim?: (() => void | Promise<void>) | undefined;
}

export interface OwnerTokenLock {
  acquire(lockPath: string): Promise<string>;
  release(lockPath: string, token: string): Promise<boolean>;
  /**
   * Make a held lock fresh again. False when it is no longer ours, or is already past the
   * stale bound: a contender may then be replacing it, so the holder must treat it as lost.
   */
  renew(lockPath: string, token: string): Promise<boolean>;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readToken(target: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(target, "utf8");
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

export function createOwnerTokenLock(options: OwnerTokenLockOptions): OwnerTokenLock {
  const { staleLockMs, lockWaitMs } = options;

  async function removeAbandonedStaging(lockPath: string): Promise<void> {
    const dir = lockPath.slice(0, lockPath.lastIndexOf("/") + 1) || ".";
    const prefix = `${lockPath.slice(lockPath.lastIndexOf("/") + 1)}.`;
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(STAGING_SUFFIX)) continue;
      const target = `${dir}${name}`;
      try {
        const stat = await fsp.lstat(target);
        if (Date.now() - stat.mtimeMs > staleLockMs) await fsp.rm(target, { force: true });
      } catch {
        // Already gone.
      }
    }
  }

  async function writeStaging(lockPath: string, token: string): Promise<string> {
    const staging = `${lockPath}.${crypto.randomUUID()}${STAGING_SUFFIX}`;
    await fsp.writeFile(staging, token, { flag: "wx", mode: PRIVATE_FILE_MODE });
    return staging;
  }

  async function acquire(lockPath: string): Promise<string> {
    const deadline = Date.now() + lockWaitMs;
    const token = crypto.randomUUID();
    await removeAbandonedStaging(lockPath);
    for (;;) {
      const staging = await writeStaging(lockPath, token);
      try {
        await fsp.link(staging, lockPath);
        return token;
      } catch (error: unknown) {
        if (!hasErrorCode(error, "EEXIST") && !hasErrorCode(error, "ENOENT")) throw error;
      } finally {
        await fsp.rm(staging, { force: true });
      }
      if (await tryTakeover(lockPath, token)) return token;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for record lock: ${lockPath}`);
      }
      await sleep(LOCK_RETRY_MS);
    }
  }

  const takeoverClaim = (lockPath: string, token: string): string => `${lockPath}.takeover-${token}${STAGING_SUFFIX}`;

  /** Returns true when this contender now holds the lock. */
  async function tryTakeover(lockPath: string, token: string): Promise<boolean> {
    let observed: string | undefined;
    try {
      const stat = await fsp.lstat(lockPath);
      if (Date.now() - stat.mtimeMs <= staleLockMs) return false;
      observed = await readToken(lockPath);
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return false;
      throw error;
    }
    if (observed === undefined) return false;
    await options.beforeTakeover?.();
    // Last check before replacing: the lock must still be the stale one we saw.
    if ((await readToken(lockPath)) !== observed) return false;
    await options.beforeClaim?.();
    const staging = await writeStaging(lockPath, token);
    // Exactly one contender may replace this particular stale token: the claim
    // is an exclusive link named for it. It is never deleted after a takeover
    // (tokens are unique, so a claim is never reused); the sweep removes it once
    // past the stale bound.
    const claim = takeoverClaim(lockPath, observed);
    try {
      await fsp.link(staging, claim);
      await options.afterClaim?.();
      // The lock may have moved on, or its holder renewed it, since the first check. A renewal
      // checks for this claim after it refreshes the lock, so one side always sees the other.
      const { mtimeMs } = await fsp.lstat(lockPath);
      if (Date.now() - mtimeMs <= staleLockMs || (await readToken(lockPath)) !== observed) {
        await fsp.rm(staging, { force: true });
        await fsp.rm(claim, { force: true });
        return false;
      }
      await fsp.rename(staging, lockPath);
    } catch (error: unknown) {
      await fsp.rm(staging, { force: true });
      // ENOENT: a concurrent sweep removed our staging file, or the lock was released; retry.
      if (hasErrorCode(error, "EEXIST") || hasErrorCode(error, "ENOENT")) return false;
      throw error;
    }
    return (await readToken(lockPath)) === token;
  }

  async function release(lockPath: string, token: string): Promise<boolean> {
    if ((await readToken(lockPath)) !== token) return false;
    try {
      await fsp.unlink(lockPath);
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return false;
      throw error;
    }
    return true;
  }

  async function renew(lockPath: string, token: string): Promise<boolean> {
    try {
      const stat = await fsp.lstat(lockPath);
      if (Date.now() - stat.mtimeMs >= staleLockMs || (await readToken(lockPath)) !== token) return false;
      const at = new Date();
      await fsp.utimes(lockPath, at, at);
      // A contender that already claimed the takeover may not have seen the fresh time.
      if (await exists(takeoverClaim(lockPath, token))) return false;
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOENT")) return false;
      throw error;
    }
    return (await readToken(lockPath)) === token;
  }

  return { acquire, release, renew };
}
