// ---------------------------------------------------------------------------
// Hardened Git invocation builder (G9.2), internal to src/git/hardened-git.ts
// ---------------------------------------------------------------------------
//
// Builds the environment, `-c` overrides and argv for one Git call against a
// repo-local history store. It runs no preflight, so only hardened-git.ts may
// import it (enforced by eslint); everything else uses runInRepoLocalStore.

import * as os from "node:os";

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

export interface HardenedGitInvocation {
  readonly command: "git";
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Build the hardened invocation of `git <args>` against the store at `gitDir`.
 *
 * This is the layer below the entry point and does not run the store
 * preflight. Production code must call `runInRepoLocalStore` in
 * `hardened-git.ts`, which refuses a store before running anything in it; an
 * eslint rule stops every other `src/**` module from importing this one. Tests
 * import it to check the policy against stores the preflight would refuse.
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
