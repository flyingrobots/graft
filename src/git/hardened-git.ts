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
  /** Text written to stdin, which is then closed. */
  readonly input?: string;
  /** Leave stdin open (for streaming commands); the timeout still bounds the run. */
  readonly keepStdinOpen?: boolean;
  /** Kill the command after this many milliseconds. Defaults to 60 seconds. */
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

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
      const outputExceeded = error !== null && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const timedOut = error !== null && !outputExceeded && error.killed === true;
      const status = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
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
  await assertNeutralRepoLocalStore(gitDir, env);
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

/** Store paths that must be real files or directories, never symlinks. */
const NO_SYMLINK_STORE_PATHS = Object.freeze(["config", "objects", "objects/info", "info", "refs"]);

/**
 * Refuse a store that carries a mechanism the invocation policy cannot switch
 * off: a store path that is not a real directory (a symlink or a gitfile), a
 * symlinked store path, files that redirect Git to another repository
 * (`commondir`, `gitdir`, `config.worktree`), files that rewrite history
 * (`info/grafts`, `shallow`), object alternates
 * (Git has no option to ignore them), and config keys outside the allowlist
 * (includes, filters, remotes, partial-clone promisors). The config file is
 * always listed when it is a regular file, without following includes.
 *
 * This is a check at one instant: a store changed between the check and the
 * command is out of scope here (G9.1 owns the hostile reader).
 */
export async function assertNeutralRepoLocalStore(
  gitDir: string,
  inheritedEnv: Readonly<Record<string, string | undefined>> = process.env,
  _bounds: StoreWalkBounds = {},
): Promise<void> {
  // A gitfile (a regular file holding `gitdir: <path>`) would make every path
  // below ENOTDIR, so each later check would pass while Git follows the file.
  // Only a real directory is a store.
  const storeKind = await entryKind(gitDir);
  if (storeKind !== "directory") {
    throw new RepoLocalStoreRefusedError(gitDir, [`the store path is not a directory (${storeKind})`]);
  }
  const reasons: string[] = [];
  for (const relative of NO_SYMLINK_STORE_PATHS) {
    if (await entryKind(path.join(gitDir, relative)) === "symlink") reasons.push(`${relative} is a symlink`);
  }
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
    ));
    if (listed.status !== 0) {
      reasons.push("store config is unreadable");
    } else {
      const names = listed.stdout.split("\0").filter((name) => name.length > 0);
      for (const key of disallowedStoreConfigKeys(names)) reasons.push(`config key ${key} is not allowed`);
    }
  }

  if (reasons.length > 0) throw new RepoLocalStoreRefusedError(gitDir, reasons);
}

/** Bounds on the store walk. */
export interface StoreWalkBounds {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
  readonly maxFileBytes?: number;
}

export class RepoLocalStoreChangedError extends Error {
  constructor(readonly gitDir: string) {
    super(`Repo-local history store ${gitDir} changed during a read`);
    this.name = "RepoLocalStoreChangedError";
  }
}

export type RepoLocalStoreRunner = (
  args: readonly string[],
  options?: Omit<HardenedGitRunOptions, "env">,
) => Promise<HardenedGitResult>;

export interface StableReadOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly bounds?: StoreWalkBounds;
}

export async function withStableRepoLocalStore<T>(
  gitDir: string,
  read: (run: RepoLocalStoreRunner) => Promise<T>,
  options: StableReadOptions = {},
): Promise<T> {
  const env = options.env ?? process.env;
  await assertNeutralRepoLocalStore(gitDir, env, options.bounds);
  return read((args, runOptions = {}) => runHardenedGit(hardenedGitInvocation(gitDir, args, env), runOptions));
}
