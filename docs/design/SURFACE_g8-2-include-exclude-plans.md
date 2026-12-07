---
title: "G8.2 include/exclude plans"
legend: SURFACE
cycle: SURFACE_g8-2-include-exclude-plans
---

# G8.2 include/exclude plans

Issue: flyingrobots/graft#164. Contract: "Exclusion, preservation, and
deletion" and "Normative state transitions" in
`SURFACE_graft-managed-workspace-store.md`; roadmap row G8.2. Builds on the
G8.1 policy ([SURFACE_g8-1-exclusion-matching-precedence.md](SURFACE_g8-1-exclusion-matching-precedence.md)),
the G5.1 plan, G5.3 precondition engine, G5.4 journal and G5.7 commit engine.

## Hill

An exclude or include is planned first and mutates nothing. Committing the
reviewed plan changes the exclusion registry exactly as reviewed. Exclude pauses
the workspace's active bindings and preserves every record. Include removes the
exclusion and leaves every binding exactly as it was: it never resumes tracking.

## Decisions

- Module `src/mcp/exclusion-lifecycle.ts`: `createExclusionLifecycle(options)`
  returns `planExclude`, `planInclude`, `commit` and `reconcile`. `commit` and
  `reconcile` match the G5.7 `OperationExecutor` shape; `createExclusionExecutors`
  returns the `{ exclude, include }` executor pair the engine takes.
- Inputs are closed: `{ workspaceId, incarnationId }`, own string properties
  only, typed IDs. The caller's object is copied once with `defineProperty`;
  unknown, inherited, accessor and non-string fields are refused
  (`MALFORMED_INPUT`).
- Exclude plan: operation `exclude`, targets `exclusion/<ws>` plus
  `binding/<hb>` for each binding that is currently active. `writeTargets`
  equals `targets`; no target-repo mutation. `retainedArtifacts` lists every
  binding as `binding/<hb>`, because exclusion deletes nothing.
- Include plan: operation `include`, target `exclusion/<ws>` only. Bindings are
  not targets, so a commit that touches one is stale by construction;
  `retainedArtifacts` lists every binding, which stays as it is.
- Preconditions: `exclusionRegistryGeneration`, `excluded` (false for exclude,
  true for include) and `bindings`, a map of binding ID to
  `{ generation, lifecycle }`. Any binding change (including a pause, which
  always advances the generation) makes the plan stale.
- Refusals: `ALREADY_EXCLUDED`, `NOT_EXCLUDED`, `EXCLUSION_UNREADABLE`,
  `BINDING_UNREADABLE` (a quarantined or key-mismatched binding), `UNAUTHORIZED`.
  A binding or registry that cannot be read refuses; nothing is assumed empty.
- Read-only planning: every read uses `RecordStore.read` with
  `{ quarantine: false }`, so planning never moves a record aside. The registry
  `get` takes the same option.
- Records read by key must match the key: a binding record whose IDs differ
  from its path is unreadable.
- Fence: the registry record's generation. Commit writes the registry with
  `expectedGeneration` equal to the fence, so a stale plan loses the CAS and
  deletes or changes nothing. The registry is global, so an unrelated
  workspace's exclude also fences a plan out (`FENCE_STALE`); the plan is cheap to
  rebuild.
- Exclude apply: registry CAS first, so maintenance and cache serving are fenced
  (G8.1) before anything else, then each planned binding is paused with reason
  `operator`. A pause that fails is listed in `failed`; the exclusion stands.
- Include apply: registry CAS only. No binding, maintenance registration, cache
  artifact or consent record is read or written.
- Authorization: the host passes an optional `authorize(workspaceId, phase)`.
  It runs before planning and committing, and runs again before any refusal that
  reveals store state (`changed` preconditions, binding or registry detail). A
  denied re-check returns the bare `UNAUTHORIZED` refusal.
- Results and plan outcomes are fresh named-field projections; the stored
  journal result is validated on replay and never echoed.
- The commit takes the plan, serialises it once and re-parses the bytes; only
  the re-parsed plan is used.
- Restart: reconcile probes by registry generation. Unchanged generation means
  `not-applied`. Advanced by exactly one with the workspace in the state the
  plan intended means `applied` (exclude then finishes the pauses). Advanced by
  one without the intended state, or by more than one, is `not-applied` or
  `indeterminate` respectively and never guesses.

## Non-goals

Forget (G8.3), purge (G8.4), prune tooling (G8.5), public tools, CLI, deny
policy, resuming bindings after include. No new production `node:path` import.

## Acceptance

Plans mutate nothing and are fresh projections; exclude pauses active bindings
and preserves records; include removes the exclusion and leaves a paused binding
paused; stale, expired, foreign or wrong-kind plans refuse with no change; a
double commit replays; two concurrent commits apply once; a binding that changes
between plan and commit stales the plan; a quarantined registry or binding fails
closed and planning leaves it in place; crash after the registry write
reconciles by finishing the pauses; indeterminate quarantines; an authorization
loss during commit hides state.
