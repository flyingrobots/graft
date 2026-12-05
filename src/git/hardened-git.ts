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
import * as os from "node:os";
import * as path from "node:path";

/** The empty tree's object name; `attr.tree` pointed at it yields no attributes. */
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Config overrides passed with `-c`. Command-line config takes precedence over
 * the store's config file, so these hold even against a hostile store config.
 */
const HARDENED_GIT_CONFIG_ENTRIES: readonly (readonly [string, string])[] = [
  ["core.hooksPath", os.devNull],
  ["core.fsmonitor", "false"],
  ["core.untrackedCache", "false"],
  ["core.pager", "cat"],
  ["core.editor", "false"],
  ["sequence.editor", "false"],
  ["core.askPass", ""],
  ["core.sshCommand", "false"],
  ["core.gitProxy", ""],
  ["core.attributesFile", os.devNull],
  ["core.alternateRefsCommand", ""],
  ["attr.tree", EMPTY_TREE_SHA1],
  ["credential.helper", ""],
  ["credential.interactive", "false"],
  ["diff.external", ""],
  ["gpg.program", "false"],
  ["commit.gpgSign", "false"],
  ["tag.gpgSign", "false"],
  ["protocol.allow", "never"],
  ["fetch.recurseSubmodules", "false"],
  ["submodule.recurse", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

export const HARDENED_GIT_CONFIG: readonly (readonly [string, string])[] = Object.freeze(
  HARDENED_GIT_CONFIG_ENTRIES.map((entry) => Object.freeze(entry)),
);

/** Global options placed before the subcommand. */
const HARDENED_GLOBAL_OPTIONS = Object.freeze([
  "--no-pager",
  "--no-replace-objects",
  "--literal-pathspecs",
]);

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

export interface HardenedGitInvocation {
  readonly command: "git";
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Build the hardened invocation of `git <args>` against the store at `gitDir`.
 * `inheritedEnv` contributes only PATH (and SystemRoot on Windows, which
 * process creation needs); every other ambient variable is dropped.
 */
export function hardenedGitInvocation(
  gitDir: string,
  args: readonly string[],
  inheritedEnv: Readonly<Record<string, string | undefined>> = process.env,
): HardenedGitInvocation {
  const env: Record<string, string> = {
    GIT_DIR: gitDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_EDITOR: "false",
    GIT_SEQUENCE_EDITOR: "false",
    EDITOR: "false",
    VISUAL: "false",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ADVICE: "0",
    LC_ALL: "C",
  };
  const pathValue = inheritedEnv["PATH"];
  if (pathValue !== undefined) env["PATH"] = pathValue;
  const systemRoot = inheritedEnv["SystemRoot"];
  if (systemRoot !== undefined) env["SystemRoot"] = systemRoot;

  const configArgs = HARDENED_GIT_CONFIG.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
  return Object.freeze({
    command: "git",
    args: Object.freeze([
      ...configArgs,
      ...HARDENED_GLOBAL_OPTIONS,
      `--git-dir=${gitDir}`,
      ...args,
    ]),
    env: Object.freeze(env),
  });
}

export interface HardenedGitResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run a hardened invocation with no stdin and a bounded output buffer. */
export function runHardenedGit(
  invocation: HardenedGitInvocation,
  options: { readonly input?: string; readonly maxBufferBytes?: number } = {},
): Promise<HardenedGitResult> {
  return new Promise((resolve) => {
    const child = execFile(invocation.command, [...invocation.args], {
      env: invocation.env,
      encoding: "utf-8",
      maxBuffer: options.maxBufferBytes ?? 16 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const status = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ status, stdout, stderr });
    });
    child.stdin?.end(options.input ?? "");
  });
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

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuse a store that carries a mechanism the invocation policy cannot switch
 * off: object alternates (Git has no option to ignore them) and config keys
 * outside the allowlist (includes, filters, remotes, partial-clone promisors).
 * The config file is listed without following includes.
 */
export async function assertNeutralRepoLocalStore(
  gitDir: string,
  inheritedEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const reasons: string[] = [];
  for (const relative of ["objects/info/alternates", "objects/info/http-alternates"]) {
    if (await exists(path.join(gitDir, relative))) reasons.push(`${relative} is present`);
  }

  const configPath = path.join(gitDir, "config");
  if (await exists(configPath)) {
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
