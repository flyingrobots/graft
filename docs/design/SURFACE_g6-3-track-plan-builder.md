---
title: "G6.3 track-plan builder"
legend: SURFACE
cycle: SURFACE_g6-3-track-plan-builder
---

# G6.3 track-plan builder

Issue: flyingrobots/graft#148. Contract: "Generic plan/commit protocol" in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).
Builds on the G6.1 history binding ([SURFACE_g6-1-history-binding-model.md](SURFACE_g6-1-history-binding-model.md))
and the G5.1 plan ([SURFACE_g5-1-canonical-operation-plan.md](SURFACE_g5-1-canonical-operation-plan.md)).

## Hill

Before anyone consents to tracking, `track-plan` shows exactly what would be
tracked: estimated files and bytes, scope, maintenance mode, ignored
categories, write targets, retention, and whether the target repository is
mutated. The result is an immutable G5.1 `track` plan, so approval binds to it.
Planning writes nothing.

## Decisions

- Module `src/mcp/track-plan.ts`. `buildTrackPlan(input)` is pure: it takes the
  enumerated file entries, so the same inputs always give the same digest.
  `scanWorkspaceFiles(root, limits)` is the only I/O: a bounded `lstat` walk
  that never follows symlinks and skips special files.
- Scope filtering: the scope root, then `include` (empty means all), then
  `exclude`, then built-in ignored categories (`vcs`, `vendor`, `generated`,
  `large`) and caller `.graftignore` patterns (`graftignore`). Each category
  reports files and bytes it removed; `estimate` counts what remains.
- A truncated scan (entry or depth limit) is refused with `ESTIMATE_INCOMPLETE`;
  a plan never states a partial estimate as complete.
- The plan is a G5.1 `track` plan. `preconditions` carry workspace, incarnation,
  tracking scope, `grantEpoch`, `historyStorage`, `maintenanceMode`, scope,
  ignored categories, `retentionDays` and the estimate, so they are digest-bound.
  Write targets are derived from ids as store-relative paths
  (`workspaces/<ws>/history/<hb>/provider`), never absolute.
- Managed storage only: `targetRepoMutation` is always false. Repo-local
  storage is refused (`REPO_LOCAL_UNSUPPORTED`); it belongs to G9.4.
- `durable-grant` maintenance requires `grantId`; `session-bound` must not
  carry one.
- No state is written. Restart and concurrency: the plan survives a
  serialize/parse round trip and drives G6.1 `activate`; concurrent builds of
  the same input yield one digest.

## Acceptance criteria

1. A docs-only scope yields a plan listing files and bytes of docs only, the
   ignored categories with counts, maintenance mode, write targets, retention
   and `targetRepoMutation: false`.
2. Digest is stable under entry order and changes with scope, maintenance mode,
   retention or estimate.
3. Denied: repo-local storage, absolute or escaping scope, malformed ids,
   mode/grant mismatch, truncated scan, empty tracked set.
4. The scanner skips symlinks and special files and enforces its limits.
5. The plan round-trips through G5.1 serialize/parse and its values activate a
   G6.1 binding that reopens from a fresh store; planning leaves the store
   unchanged.

## Non-goals

Approval (G5.2), commit and precondition recheck (G5.3), store initialization
(G6.4), transactional activation (G6.5), public tools and CLI, repo-local plans
(G9.4).
