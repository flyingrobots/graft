---
title: "Ambient Git neutralization for repo-local history stores"
legend: "SURFACE"
cycle: "G9.2"
source_backlog: "flyingrobots/graft#173"
---

# Ambient Git neutralization for repo-local history stores

Source: roadmap slice G9.2 in
`SURFACE_graft-managed-workspace-store-roadmap.md` (hard sequencing rule 6:
no repo-local WARP through ambient Git execution) and the "Repo-local WARP
Safety" section of `SURFACE_graft-managed-workspace-store.md`.

## Hill

Graft code that runs Git against a repo-local history store has one entry
point, `runInRepoLocalStore` in `src/git/hardened-git.ts`. It refuses a store
that carries a mechanism Git cannot be told to ignore. It then runs Git with
no ambient configuration, no user-controlled programs and no network access.

## Acceptance criteria

- The invocation inherits only `PATH` (and `SystemRoot` on Windows) from the
  caller's environment.
- No hook, filter, credential helper, askpass program, editor, pager, remote
  helper or ssh command runs, whether it comes from the environment, from
  global or system config, or from the store's own config.
- Replacement refs are not honored, objects are not fetched lazily, and no
  transport protocol is allowed.
- The preflight refuses a store when any of these holds:
  - the store path is not a real directory (for example a symlink, or a
    gitfile holding `gitdir: <path>`);
  - `config`, `objects`, `objects/info`, `info` or `refs` is a symlink;
  - `commondir`, `gitdir` or `config.worktree` is present;
  - `info/grafts` or `shallow` is present, since either rewrites the commit
    graph Git reports;
  - `objects/info/alternates` or `objects/info/http-alternates` is present;
  - a store config key is outside the allowlist.
- Every run has a timeout. A run killed by the timeout reports `timedOut`. A
  run stopped by the output bound reports `outputExceeded`, not `timedOut`.
- The preflight lists every refusal reason. It checks the config even when it
  has already found a structural reason.
- Each mechanism is planted in a real temp store. A test shows it firing
  without the policy and not firing under it.

## Decisions

- **Config allowlist, not denylist.** Git always reads `$GIT_DIR/config`.
  `-c` cannot clear sections with arbitrary names (`filter.<x>.*`,
  `includeIf.<cond>.path`), and it cannot turn off includes. So the preflight
  accepts only a short list of keys:
  - `core.repositoryformatversion`, `core.filemode`, `core.bare`,
    `core.logallrefupdates`, `core.ignorecase`, `core.precomposeunicode` and
    `core.symlinks`;
  - `extensions.objectformat` and `extensions.refstorage`;
  - `user.name` and `user.email`.

  It refuses everything else. G9.1 may widen the list with evidence.
- **Redirecting files are refused, not resolved.** `commondir`, `gitdir` and
  `config.worktree` make Git read another directory's config and objects,
  which the preflight never inspected. A bare history store needs none of
  them. Following the redirect and checking its target would double the
  surface for no benefit.
- **Alternates are refused.** Git has no option to ignore
  `objects/info/alternates`.
- **No `--no-lazy-fetch` flag.** Graft supports Git 2.31, and that flag
  arrived in 2.44. Lazy fetch is blocked instead by three layers:
  - `GIT_NO_LAZY_FETCH`;
  - the protocol block (`protocol.allow=never`, an empty
    `GIT_ALLOW_PROTOCOL` and `GIT_PROTOCOL_FROM_USER=0`);
  - the preflight's refusal of `extensions.partialClone` and `remote.*`.
- **Defence in depth.** Most mechanisms are closed by more than one layer
  (environment, `-c` override and preflight).
- **An internal builder module.** `hardenedGitInvocation` lives in
  `src/git/hardened-git-invocation.ts`, so tests can check the policy against
  stores the preflight would refuse. Production code calls
  `runInRepoLocalStore`. An eslint `no-restricted-syntax` rule stops every
  `src/**` module except `hardened-git.ts` from loading that module, whether
  by named import, namespace import, dynamic `import()` or re-export. A
  dynamic import with a computed specifier can't be checked statically.
- **Stdin failures are results, not crashes.** A command that exits without
  reading its input makes the write fail with EPIPE. The run reports
  `stdinFailed` instead of crashing the process.

## Playback questions

- Can repo-local history code run Git without passing through the preflight?
  It should not. The entry point is the only exported runner.
- Does a hostile store config, a hostile global config or a hostile
  environment make Git start any program other than Git itself?
- Does a store that points elsewhere, through alternates, `commondir`,
  includes or symlinks, cause Git to read anything the preflight did not see?

## Restart and concurrency

These don't apply to this slice. The policy is stateless: it writes no
journal, takes no lock and keeps no cache. Each call checks the store and
then runs one command. Two concurrent calls share nothing.

## Non-goals

- **Checking objects as hostile input.** Bounds on objects, decompression,
  tree depth, refs and traversal belong to G9.1.
- **Changes between the check and the command.** A store that changes after
  the preflight is out of scope here; G9.1 and the store's ownership checks
  cover it.
- **Wiring into callers.** Wiring repo-local history code (G9.5 and G9.6)
  through the entry point is left to those slices. Adopting the policy for
  the managed sidecar (`src/warp/sidecar.ts`) is also out of scope.
