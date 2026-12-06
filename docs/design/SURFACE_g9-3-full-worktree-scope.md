---
title: "G9.3 full-worktree scope enforcement"
legend: "SURFACE"
cycle: "G9.3"
source_backlog: "flyingrobots/graft#174"
---

# G9.3 full-worktree scope enforcement

Source: roadmap slice G9.3 and the "one logical history binding = one physical
history store" rule in `SURFACE_graft-managed-workspace-store.md`. Builds on
the G2.3 normalizer and the G2.4 scope algebra.

## Hill

A repo-local history binding is accepted only when its scope provably covers
the whole worktree. A partial scope, a scope Graft cannot prove full, and a
malformed scope are all refused with a stable code. No repo-local binding
exists in v1 with a partial scope.

## Acceptance criteria

- `checkRepoLocalBindingScope(binding)` takes `{historyBindingId, storage,
  scope}`. Unknown keys, a non-string `historyBindingId` and a `storage` other
  than `repo-local` or `graft-managed` are refused.
- `graft-managed` bindings are not subject to this rule and pass.
- A `repo-local` binding passes only when `relateScopes(scope, FULL)` is
  `equivalent` to the full worktree `{root:"", include:["**"], exclude:[]}`.
- Refusal codes: `INVALID_BINDING`, `INVALID_SCOPE` (G2.3 rejection carried in
  `reason`) and `PARTIAL_SCOPE`.
- The result shape is closed: `{ok:true}` or `{ok:false, code, reason?}`.

## Decisions

- **Prove, don't guess.** Full means the G2.4 algebra proves `equivalent` to
  the full worktree. `unknown` is refused, so any exclude rule, glob that is
  not a pure prefix, or exotic spelling fails closed. Spellings that
  normalize to the whole tree (`**`, `**/*`, a union containing one of them)
  are accepted.
- **A sub-root is partial.** Root `docs/` with `**` is a partial scope.
- **Excludes are partial.** Even excluding `.graft` fails; `.graft` is
  hard-ignored by the indexer already, so a binding does not need to say so.
- **A pure guard.** Nothing creates repo-local bindings yet (track-plan
  refuses them as `REPO_LOCAL_UNSUPPORTED`; G9.4/G9.5 add them). This slice
  ships the guard they must call. It holds no state, so restart and
  concurrency tests do not apply: the verdict depends only on the input.

## Playback questions

- Can a docs-only repo-local binding be created? The guard refuses it.
- Can an unprovable scope slip through as full? No; `unknown` is refused.

## Non-goals

Wiring into track-plan (G9.4), manifest format (G9.5).
