// ---------------------------------------------------------------------------
// Hardened Git invocation policy for repo-local history stores (G9.2)
// ---------------------------------------------------------------------------
//
// Repo-local `.graft` and WARP state are untrusted repository input. Graft
// must never run ordinary Git against such a store with ambient config and
// environment (roadmap hard sequencing rule 6). This module owns the single
// invocation policy that repo-local history code uses instead:
//
// - a fresh environment that inherits only PATH and pins every Git variable
//   that could reach a user-controlled program, file, or network endpoint;
// - `-c` overrides, which outrank the store's own config file;
// - global options that disable pagers and replacement refs (lazy fetch is
//   off through GIT_NO_LAZY_FETCH, which Git older than 2.44 ignores, so the
//   preflight also refuses partial-clone and remote config);
// - a store preflight that refuses mechanisms Git has no switch for
//   (object alternates) and any store config key outside a small allowlist.

import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  hardenedGitInvocation,
  type HardenedGitInvocation,
} from "./hardened-git-invocation.js";

/** Store config keys a repo-local history store may carry. Everything else is refused. */
export const ALLOWED_STORE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "extensions.objectformat",
  "extensions.refstorage",
  "user.name",
  "user.email",
]);

export interface HardenedGitResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The run was killed because it outlived its timeout. */
  readonly timedOut: boolean;
  /** The run was stopped because its output exceeded the buffer bound. */
  readonly outputExceeded: boolean;
  /** Writing the input failed, for example because the command exited without reading it. */
  readonly stdinFailed: boolean;
}

export interface HardenedGitRunOptions {
  /** Environment to take PATH from; defaults to the process environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Text written to stdin, which is then closed. A caller that sends input
   * must check `stdinFailed` on the result: a command that exits without
   * reading it makes the write fail, and its output is then not a full answer.
   */
  readonly input?: string;
  /** Leave stdin open (for streaming commands); the timeout still bounds the run. */
  readonly keepStdinOpen?: boolean;
  /** Kill the command after this many milliseconds. Defaults to 60 seconds. */
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Classify how `execFile` ended. Node may mark a run killed for exceeding its
 * output buffer as well as for a timeout, so an overflow is decided from the
 * error code first and never counts as a timeout.
 */
export function classifyExit(
  error: { readonly code?: unknown; readonly killed?: boolean } | null,
): { readonly status: number; readonly timedOut: boolean; readonly outputExceeded: boolean } {
  const outputExceeded = error !== null && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
  const timedOut = error !== null && !outputExceeded && error.killed === true;
  const status = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
  return { status, timedOut, outputExceeded };
}

function runHardenedGit(
  invocation: HardenedGitInvocation,
  options: HardenedGitRunOptions = {},
): Promise<HardenedGitResult> {
  return new Promise((resolve) => {
    let stdinFailed = false;
    const child = execFile(invocation.command, [...invocation.args], {
      env: invocation.env,
      encoding: "utf-8",
      maxBuffer: options.maxBufferBytes ?? 16 * 1024 * 1024,
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const { status, timedOut, outputExceeded } = classifyExit(error);
      resolve({ status, stdout, stderr, timedOut, outputExceeded, stdinFailed });
    });
    // A command may exit without reading its input; the write then fails with
    // EPIPE, which must be reported rather than crash the process.
    child.stdin?.on("error", () => { stdinFailed = true; });
    if (options.keepStdinOpen === true) {
      if (options.input !== undefined) child.stdin?.write(options.input);
    } else {
      child.stdin?.end(options.input ?? "");
    }
  });
}

/**
 * The one entry point for running Git against a repo-local history store:
 * refuse the store unless it passes `assertNeutralRepoLocalStore`, then run
 * `git <args>` under the hardened invocation policy with a timeout.
 */
export async function runInRepoLocalStore(
  gitDir: string,
  args: readonly string[],
  options: HardenedGitRunOptions = {},
): Promise<HardenedGitResult> {
  const env = options.env ?? process.env;
  await assertNeutralRepoLocalStore(gitDir, env, {}, options.timeoutMs);
  return runHardenedGit(hardenedGitInvocation(gitDir, args, env), options);
}

export class RepoLocalStoreRefusedError extends Error {
  constructor(readonly gitDir: string, readonly reasons: readonly string[]) {
    super(`Refusing repo-local history store ${gitDir}: ${reasons.join("; ")}`);
    this.name = "RepoLocalStoreRefusedError";
  }
}

/** Store config keys outside the allowlist; names are compared case-insensitively. */
export function disallowedStoreConfigKeys(names: readonly string[]): readonly string[] {
  return names.filter((name) => !ALLOWED_STORE_CONFIG_KEYS.has(name.toLowerCase()));
}

type EntryKind = "absent" | "symlink" | "directory" | "other";

async function entryKind(target: string): Promise<EntryKind> {
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) return "symlink";
    return stat.isDirectory() ? "directory" : "other";
  } catch {
    return "absent";
  }
}

/**
 * Files that point Git at another repository's directory or config. A bare
 * history store needs none of them, and following one would read config and
 * objects that the preflight never inspected.
 */
const REDIRECTING_STORE_FILES = Object.freeze(["commondir", "gitdir", "config.worktree"]);

/** Files that rewrite the commit graph Git reports. A history store needs neither. */
const HISTORY_REWRITING_STORE_FILES = Object.freeze(["info/grafts", "shallow"]);

/**
 * Refuse a store that carries a mechanism the invocation policy cannot switch
 * off: a store path that is not a real directory (a symlink or a gitfile), a
 * symlink or special file anywhere in the store, a store beyond the walk bounds, files that redirect Git to another repository
 * (`commondir`, `gitdir`, `config.worktree`), files that rewrite history
 * (`info/grafts`, `shallow`), object alternates
 * (Git has no option to ignore them), and config keys outside the allowlist
 * (includes, filters, remotes, partial-clone promisors). The config file is
 * always listed when it is a regular file, without following includes.
 *
 * The whole store is walked first (see `walkStore`): no entry may be a
 * symlink or a special file, and the store must fit the walk bounds.
 *
 * This is a check at one instant. Reads that must not observe a store changed
 * after the check go through `withStableRepoLocalStore`.
 */
export async function assertNeutralRepoLocalStore(
  gitDir: string,
  inheritedEnv: Readonly<Record<string, string | undefined>> = process.env,
  bounds: StoreWalkBounds = {},
  timeoutMs?: number,
): Promise<void> {
  await preflightRepoLocalStore(gitDir, inheritedEnv, bounds, timeoutMs);
}

/** The preflight; returns the store fingerprint it saw. */
async function preflightRepoLocalStore(
  gitDir: string,
  inheritedEnv: Readonly<Record<string, string | undefined>>,
  bounds: StoreWalkBounds,
  timeoutMs?: number,
): Promise<StoreWalk> {
  // A gitfile (a regular file holding `gitdir: <path>`) would make every path
  // below ENOTDIR, so each later check would pass while Git follows the file.
  // Only a real directory is a store.
  const storeKind = await entryKind(gitDir);
  if (storeKind !== "directory") {
    throw new RepoLocalStoreRefusedError(gitDir, [`the store path is not a directory (${storeKind})`]);
  }
  const walk = await walkStore(gitDir, bounds);
  const reasons: string[] = [...walk.reasons];
  for (const relative of [
    ...REDIRECTING_STORE_FILES,
    ...HISTORY_REWRITING_STORE_FILES,
    "objects/info/alternates",
    "objects/info/http-alternates",
  ]) {
    if (await entryKind(path.join(gitDir, relative)) !== "absent") reasons.push(`${relative} is present`);
  }

  const configPath = path.join(gitDir, "config");
  const configKind = await entryKind(configPath);
  if (configKind === "directory") reasons.push("config is not a regular file");
  if (configKind === "other") {
    const listed = await runHardenedGit(hardenedGitInvocation(
      gitDir,
      ["config", "--file", configPath, "--no-includes", "--list", "--name-only", "-z"],
      inheritedEnv,
    ), timeoutMs === undefined ? {} : { timeoutMs });
    if (listed.status !== 0) {
      reasons.push("store config is unreadable");
    } else {
      const names = listed.stdout.split("\0").filter((name) => name.length > 0);
      for (const key of disallowedStoreConfigKeys(names)) reasons.push(`config key ${key} is not allowed`);
    }
  }

  if (reasons.length > 0) throw new RepoLocalStoreRefusedError(gitDir, reasons);
  return walk;
}


// ---------------------------------------------------------------------------
// Store walk and stable reads (G9.1)
// ---------------------------------------------------------------------------

/** Bounds on the store walk. Defaults: 200 000 entries, depth 32, 2 GiB per file. */
export interface StoreWalkBounds {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
  readonly maxFileBytes?: number;
}

const DEFAULT_WALK_BOUNDS = Object.freeze({
  maxEntries: 200_000,
  maxDepth: 32,
  maxFileBytes: 2 * 1024 * 1024 * 1024,
});

interface StoreWalk {
  readonly reasons: readonly string[];
  /** Kind, device, inode, link count, size, mtime and ctime of every entry, in walk order. */
  readonly fingerprint: string;
  /** The newest mtime or ctime the walk saw, in nanoseconds. */
  readonly newestStampNs: bigint;
}

/**
 * Walk every entry below the store without following symlinks. Git reads many
 * store paths besides the few G9.2 names (`HEAD`, `index`, `packed-refs`,
 * `logs`, `objects/pack`, commit-graphs, loose refs and objects), and a
 * symlink at any of them makes Git read outside the store; a FIFO makes Git
 * block. A Graft-owned history store needs neither, so both are refused
 * rather than resolved.
 */
async function walkStore(gitDir: string, bounds: StoreWalkBounds): Promise<StoreWalk> {
  const maxEntries = bounds.maxEntries ?? DEFAULT_WALK_BOUNDS.maxEntries;
  const maxDepth = bounds.maxDepth ?? DEFAULT_WALK_BOUNDS.maxDepth;
  const maxFileBytes = BigInt(bounds.maxFileBytes ?? DEFAULT_WALK_BOUNDS.maxFileBytes);
  const reasons: string[] = [];
  const prints: string[] = [];
  let entries = 0;
  let newestStampNs = 0n;

  const stamp = (relative: string, kind: string, stat: BigIntStats): void => {
    prints.push([relative, kind, stat.dev, stat.ino, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join("\0"));
    if (stat.mtimeNs > newestStampNs) newestStampNs = stat.mtimeNs;
    if (stat.ctimeNs > newestStampNs) newestStampNs = stat.ctimeNs;
  };

  const visit = async (directory: string, relativeDir: string, depth: number): Promise<boolean> => {
    let names: string[];
    try {
      names = (await fs.readdir(directory)).sort();
    } catch {
      reasons.push(`${relativeDir === "" ? "the store" : relativeDir} is unreadable`);
      return true;
    }
    for (const name of names) {
      entries++;
      if (entries > maxEntries) {
        reasons.push(`the store has more than ${String(maxEntries)} entries`);
        return false;
      }
      const relative = relativeDir === "" ? name : `${relativeDir}/${name}`;
      const absolute = path.join(directory, name);
      let stat: BigIntStats;
      try {
        stat = await fs.lstat(absolute, { bigint: true });
      } catch {
        // Vanished between readdir and lstat: the fingerprint records it.
        prints.push(`${relative}\0vanished`);
        continue;
      }
      if (stat.isSymbolicLink()) {
        stamp(relative, "symlink", stat);
        reasons.push(`${relative} is a symlink`);
      } else if (stat.isDirectory()) {
        stamp(relative, "directory", stat);
        if (depth + 1 > maxDepth) {
          reasons.push(`${relative} is nested deeper than ${String(maxDepth)}`);
        } else if (!await visit(absolute, relative, depth + 1)) {
          return false;
        }
      } else if (stat.isFile()) {
        stamp(relative, "file", stat);
        if (stat.size > maxFileBytes) reasons.push(`${relative} is larger than ${String(maxFileBytes)} bytes`);
        // A second link lets a path outside the store rewrite this file.
        if (stat.nlink > 1n) reasons.push(`${relative} has ${String(stat.nlink)} hard links`);
      } else {
        stamp(relative, "special", stat);
        reasons.push(`${relative} is not a regular file or directory`);
      }
    }
    return true;
  };

  try {
    stamp("", "directory", await fs.lstat(gitDir, { bigint: true }));
  } catch {
    prints.push("\0vanished");
  }
  await visit(gitDir, "", 0);
  return { reasons, fingerprint: prints.join("\n"), newestStampNs };
}

export class RepoLocalStoreChangedError extends Error {
  constructor(readonly gitDir: string) {
    super(`Repo-local history store ${gitDir} changed during a read; the result was discarded`);
    this.name = "RepoLocalStoreChangedError";
  }
}

/** Runs one Git command against the store already checked by the enclosing stable read. */
export type RepoLocalStoreRunner = (
  args: readonly string[],
  options?: Omit<HardenedGitRunOptions, "env">,
) => Promise<HardenedGitResult>;

export interface StableReadOptions {
  /** Environment to take PATH from; defaults to the process environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly bounds?: StoreWalkBounds;
  /** Bounds the preflight's config listing; each run's own `timeoutMs` bounds its Git command. Defaults to 60 seconds. */
  readonly timeoutMs?: number;
  /**
   * The trusted directory the store lives under. Pass the Graft-managed
   * directory (for example `<repo>/.graft`), not the repository root: the
   * root's own mtime and ctime are fingerprinted, so any entry created or
   * removed directly in it during a read fails that read as changed. The
   * root's ancestors are trusted and not checked.
   */
  readonly trustedRoot: string;
  /** Wall clock for the granularity wait; defaults to the system clock. */
  readonly clock?: StoreClock;
}

/**
 * Run a group of read-only Git commands against a repo-local store and
 * return `read`'s result only if the store looked the same after the group
 * as in the preflight. Creating, removing or renaming an entry changes its
 * directory's mtime and ctime, and ctime cannot be set from user space, so a
 * path planted and removed during the read is still seen.
 *
 * For reads only: a command that writes to the store changes the
 * fingerprint and is always refused.
 */
export async function withStableRepoLocalStore<T>(
  gitDir: string,
  read: (run: RepoLocalStoreRunner) => Promise<T>,
  options: StableReadOptions,
): Promise<T> {
  const env = options.env ?? process.env;
  const bounds = options.bounds ?? {};
  const clock = options.clock ?? SYSTEM_CLOCK;
  const pathBefore = await walkStorePath(gitDir, options.trustedRoot);
  if (pathBefore.reasons.length > 0) throw new RepoLocalStoreRefusedError(gitDir, pathBefore.reasons);
  const before = await preflightRepoLocalStore(gitDir, env, bounds, options.timeoutMs);
  const waitReason = await waitPastGranularity(
    clock,
    before.newestStampNs > pathBefore.newestStampNs ? before.newestStampNs : pathBefore.newestStampNs,
  );
  if (waitReason !== null) throw new RepoLocalStoreRefusedError(gitDir, [waitReason]);
  const result = await read((args, runOptions = {}) =>
    runHardenedGit(hardenedGitInvocation(gitDir, args, env), runOptions));
  const pathAfter = await walkStorePath(gitDir, options.trustedRoot);
  const after = await walkStore(gitDir, bounds);
  if (
    pathAfter.reasons.length > 0 || pathAfter.fingerprint !== pathBefore.fingerprint
    || after.reasons.length > 0 || after.fingerprint !== before.fingerprint
  ) {
    throw new RepoLocalStoreChangedError(gitDir);
  }
  return result;
}

/** Wall clock used to wait out timestamp granularity; injectable for tests. */
export interface StoreClock {
  nowNs(): bigint;
  sleep(ms: number): Promise<void>;
}

const SYSTEM_CLOCK: StoreClock = Object.freeze({
  nowNs: (): bigint => BigInt(Date.now()) * 1_000_000n,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); }),
});

/**
 * The largest filesystem timestamp granularity the fingerprint tolerates.
 * HFS+, ext3 and many network filesystems stamp to the second; FAT's
 * two-second mtime is not supported.
 */
const TIMESTAMP_GRANULARITY_NS = 1_000_000_000n;

/**
 * Racy-Git wait: do not run Git until the wall clock is more than one
 * granularity step past the newest timestamp the preflight saw. On a
 * filesystem that stamps to the second, a change made in the same second as
 * the preflight could otherwise carry the same timestamp and pass the
 * comparison. After the wait, any change made while Git runs, including the
 * undoing of a swap, carries a timestamp newer than every one the preflight
 * recorded. Stores untouched for over a second do not wait at all.
 */
async function waitPastGranularity(clock: StoreClock, newestStampNs: bigint): Promise<string | null> {
  const start = clock.nowNs();
  if (newestStampNs > start + FUTURE_STAMP_TOLERANCE_NS) return "a store timestamp is in the future";
  const target = newestStampNs + TIMESTAMP_GRANULARITY_NS;
  // Bounded by the sleep time requested, not by the clock, so a clock that
  // stops advancing cannot keep the loop alive.
  let slept = 0;
  for (let now = start; now <= target; now = clock.nowNs()) {
    if (slept >= MAX_TOTAL_WAIT_MS) return "the timestamp wait exceeded its bound";
    const ms = Math.min(Number((target - now) / 1_000_000n) + 1, MAX_SLEEP_MS);
    slept += ms;
    await clock.sleep(ms);
  }
  return null;
}

/**
 * A timestamp further ahead of the clock than this is refused rather than
 * waited for, so a planted 2099 mtime cannot stall a read.
 */
const FUTURE_STAMP_TOLERANCE_NS = 1_000_000_000n;
/** Longest single sleep, and longest total wait, in milliseconds. */
const MAX_SLEEP_MS = 2_000;
const MAX_TOTAL_WAIT_MS = 2_500;

/**
 * Check and fingerprint every path component from below `trustedRoot` down to
 * the store itself. Each must be a real directory, never a symlink. Renaming a
 * parent away and putting a symlink in its place, even when undone before the
 * second walk, changes the restored directory's ctime and so the fingerprint.
 */
async function walkStorePath(gitDir: string, trustedRoot: string): Promise<StoreWalk> {
  const relative = path.relative(path.resolve(trustedRoot), path.resolve(gitDir));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return { reasons: ["the store is not below the trusted root"], fingerprint: "", newestStampNs: 0n };
  }
  const reasons: string[] = [];
  const prints: string[] = [];
  let current = path.resolve(trustedRoot);
  let rootStat: BigIntStats;
  let rootReal: string;
  try {
    rootStat = await fs.lstat(current, { bigint: true });
    rootReal = await fs.realpath(current);
  } catch {
    return { reasons: ["the trusted root is missing"], fingerprint: "", newestStampNs: 0n };
  }
  if (rootStat.isSymbolicLink()) {
    return { reasons: ["the trusted root is a symlink"], fingerprint: "", newestStampNs: 0n };
  }
  if (!rootStat.isDirectory()) {
    return { reasons: ["the trusted root is not a directory"], fingerprint: "", newestStampNs: 0n };
  }
  prints.push([rootReal, rootStat.dev, rootStat.ino, rootStat.mtimeNs, rootStat.ctimeNs].join("\0"));
  let newestStampNs = rootStat.mtimeNs > rootStat.ctimeNs ? rootStat.mtimeNs : rootStat.ctimeNs;
  const components = relative.split(path.sep);
  for (let i = 0; i < components.length; i++) {
    current = path.join(current, components[i] ?? "");
    const shown = components.slice(0, i + 1).join("/");
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(current, { bigint: true });
    } catch {
      reasons.push(`${shown} is missing`);
      break;
    }
    prints.push([shown, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.isSymbolicLink()].join("\0"));
    if (stat.mtimeNs > newestStampNs) newestStampNs = stat.mtimeNs;
    if (stat.ctimeNs > newestStampNs) newestStampNs = stat.ctimeNs;
    if (stat.isSymbolicLink()) {
      reasons.push(`${shown} is a symlink`);
      break;
    }
    if (!stat.isDirectory()) {
      reasons.push(`${shown} is not a directory`);
      break;
    }
  }
  return { reasons, fingerprint: prints.join("\n"), newestStampNs };
}
