---
title: "G9.4 repo-local track plan"
legend: "SURFACE"
cycle: "G9.4"
source_backlog: "flyingrobots/graft#175"
---

# G9.4 repo-local track plan

Issue: flyingrobots/graft#175. Contract: "Repo-local" rules in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
(stronger consent, authorized target write capability, full-worktree scope).
Builds on the G6.3 builder ([SURFACE_g6-3-track-plan-builder.md](SURFACE_g6-3-track-plan-builder.md))
and the G9.3 guard ([SURFACE_g9-3-full-worktree-scope.md](SURFACE_g9-3-full-worktree-scope.md)).

## Hill

Before anyone consents to repo-local history, a plan states exactly which
repository paths Graft would write, that the whole worktree is tracked, and
that the target repository is mutated. Approving it needs a different approval
scope than managed tracking, and committing it needs a live grant holding
`workspace-mutate-target` for that workspace. Planning writes nothing.

## Decisions

- `buildRepoLocalTrackPlan(input)` in `src/mcp/track-plan.ts` shares the G6.3
  core with `buildTrackPlan`. `buildTrackPlan` still refuses `repo-local`
  (`REPO_LOCAL_UNSUPPORTED`): the two storage targets never share an entry
  point, so a managed caller cannot produce a target-mutating plan by accident.
- Input adds a closed `consent` object `{scope: "repo-local-history",
  targetWriteAcknowledged: true}`. Only own properties count; unknown,
  inherited or wrongly typed fields are refused (`INVALID_CONSENT`).
- Scope must satisfy the G9.3 guard (the builder's whole-tree root `.` is
  passed to it as `""`) (`checkRepoLocalBindingScope`); a partial
  or unprovable scope is `PARTIAL_SCOPE`, a malformed one `INVALID_SCOPE`.
- Exact target writes: `writeTargets` lists the exact paths, never a glob or
  directory: `.graft/manifest.json`, `.graft/history/<hb>/provider` (inside the
  target repo) and `workspaces/<ws>/history/<hb>/binding` (managed store).
  `targetRepoMutation` is true.
- The approval scope is `enable_repo_local_history`, so a token minted for
  managed `enable_structural_history` fails the G5.2 scope check.
- Preconditions bind `historyStorage: "repo-local"`, `scopeAuthority:
  "full-worktree"`, `requiredCapability: "workspace-mutate-target"` and the
  consent scope into the digest.
- `authorizeRepoLocalTrackPlan(capabilities, credential, plan)` asks the G2.2
  store for `workspace-mutate-target`/`mutate` on the plan's workspace. A plan
  that is not a repo-local track plan is refused before the store is asked.
  Approval tokens do not stand in for the capability.

## Acceptance criteria

1. A full-worktree repo-local plan lists exact write targets, `targetRepoMutation
   true`, repo-local storage, full-worktree authority and the stronger approval scope.
2. Denied: partial or unprovable scope, missing/extra/inherited/mistyped consent,
   non-string ids, managed storage through the repo-local entry point.
3. Authorization needs a live grant with `workspace-mutate-target` for the plan's
   workspace; other capabilities, other workspaces, revoked grants and managed
   plans are refused.
4. Plans round-trip through serialize/parse; concurrent builds and concurrent
   authorizations agree.

## Playback questions

- Can a docs-only repo-local plan be built? No.
- Does a managed approval or `workspace-manage-history` authorize it? No.

## Non-goals

Creating the manifest or binding (G9.5), attachment validation (G9.6), deletion
(G9.7), migration (G9.8), public tools.
