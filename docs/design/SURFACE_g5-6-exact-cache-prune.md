---
title: "G5.6 exact cache-prune consumer"
legend: SURFACE
cycle: SURFACE_g5-6-exact-cache-prune
---

# G5.6 exact cache-prune consumer

Issue: flyingrobots/graft#144. Contract: "Prune" and "Crash-consistent
mutation semantics" in `SURFACE_graft-managed-workspace-store.md`. Builds on the
G4.1 to G4.3 cache (`src/cache/`) and the G5.1 plan, G5.3 precondition engine
and G5.4 journal.

## Hill

A cache prune is planned first and mutates nothing. Committing the reviewed
plan deletes exactly the reviewed artifact set: never an artifact outside it,
never twice, and a restart mid-commit reconciles or quarantines.

## Decisions

- Module `src/cache/cache-prune.ts`: `planCachePrune` and `commitCachePrune`
  over the incarnation cache layout. It exports `artifactPath` and the stored
  artifact guard from `incarnation-cache.ts` rather than duplicating them.
- Plan: operation `prune`, targets `cache/<kind>/<artifactId>` (sorted by the
  G5.1 builder), `writeTargets` equal to targets, no target-repo mutation.
  Selection is an explicit filter (`kinds`, `artifactIds`); an empty selection
  is `EMPTY_TARGET_SET`. Planning only reads. Artifacts whose record is
  quarantined or fails the strict guard are excluded and reported, never
  planned.
- Preconditions: `incarnationAttachable`, `fenceGeneration`, and a
  `generations` map of target to record generation.
- Fence: record `.../cache/prune-fence.json` (`workspaceId`, `incarnationId`,
  `lastOperationId`), whose store generation is the journal fence. Its IDs
  must match its path; a quarantined fence fails closed (commit refused with
  `FENCE_UNREADABLE`).
- Commit runs `journal.execute`; inside `apply` the G5.3 `guardedCommit` rechecks
  the observation (target set present with the planned generations, incarnation
  attachable, fence unchanged). Any difference refuses with
  `OPERATION_PLAN_STALE` and deletes nothing. A new artifact that appeared
  after planning is never deleted.
- Apply bumps the fence (CAS) recording the operation ID, then removes each
  target with its planned generation. An individual removal failure is
  reported in `failed` (status `partial`); the fence has moved so the plan is
  spent and a new plan covers the rest.
- Retry: the idempotency key (namespaced `cache-prune/`) replays the stored
  result without deleting again. A rival plan on the same incarnation sees a
  moved fence.
- Restart: `reconcileCachePrune` probes each prepared record. Fence
  unchanged means `not-applied`. Fence advanced by this operation means roll
  forward: delete the remaining subject targets and report `applied`. Any other
  fence state is `indeterminate` and quarantines.
- Approval (G5.2) and consent (G5.5) are enforced by the caller before commit;
  an approval token is single use, so it cannot sit inside a retryable commit.

## Non-goals

Registry-wide prune and `workspace_prune` tool wiring (G8), retention-age
selection (G4.8), CLI. No new production `node:path` import.

## Acceptance

Plan mutates nothing; commit deletes exactly the plan set; extra artifact
survives; stale generation, vanished target, fence move, expired plan and
non-prune or foreign plan refuse with no deletion; retry replays; two
concurrent commits of one plan delete once; rival plan refused; crash after
fence bump reconciles by roll-forward, crash before bump aborts; indeterminate
quarantines; quarantined artifact and fence fail closed; a fence record whose
IDs do not match its path is quarantined.
