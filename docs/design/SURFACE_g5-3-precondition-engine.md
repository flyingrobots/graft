# G5.3 - Precondition engine

Issue: flyingrobots/graft#141. Builds on G5.1 (`src/contracts/operation-plan.ts`).
Contract: "Generic plan/commit protocol" in `SURFACE_graft-managed-workspace-store.md`
("Activation revalidates all preconditions. Material change returns `OPERATION_PLAN_STALE`.").

## Hill

At commit time, the facts a reviewer approved are rechecked against freshly
observed state. If any material fact changed, commit is refused with
`OPERATION_PLAN_STALE` and a sorted list of the changed facts. A reviewed plan
cannot mutate a different resource set.

## Design

Module `src/contracts/operation-precondition-engine.ts`, pure: the caller
supplies an `Observation` read at commit time; the engine does no I/O and takes
the clock as a parameter.

`recheckPreconditions(plan, observed, now)`:

- Expiry: expired plan is stale (`expired`).
- Incarnation and workspace: `observed.workspaceId` and `observed.incarnationId`
  must equal the plan's (`incarnationId`, `workspaceId`).
- Every key in `plan.preconditions` (scope id, visibility/grant epoch, storage
  mode, maintenance mode, generations, and any future key) must be present in
  `observed.preconditions` and deep-equal. A key the observation lacks is stale
  (fail closed): an unobservable fact is not a satisfied fact. Observed extra
  keys are ignored; the plan's reviewed keys define what is material.
- Target paths: `observed.targets` must equal `plan.effects.targets` as a set
  (delegates to `verifyPlanTargets`).
- All mismatches are collected, not just the first, as sorted `changed` keys
  (`incarnationId`, `precondition:<key>`, `targets`, `expired`, ...) so a
  caller can report them. Values are never echoed (may be sensitive paths).

Result: `{ ok: true }` or `{ ok: false, reason: "OPERATION_PLAN_STALE", changed: string[] }`.

`guardedCommit(plan, readObservation, apply, now)` is the commit gate: it
rechecks, and only when fresh runs `apply`. `readObservation` is invoked after
the caller holds its commit lock, so the recheck and the mutation are one
critical section; a generation bump between plan and commit is stale.

## Non-goals

Approval validation (G5.2), journal, idempotency and reconciliation (G5.4),
actual storage readers and locking (callers supply them). Restart: the plan is
re-obtained through `parseOperationPlan`, then rechecked; the engine keeps no
state across restarts.

## Acceptance

Each material change (incarnation, workspace, scope, epoch, storage mode,
maintenance mode, generation, target path set, expiry) yields stale; missing
observed key yields stale; unchanged state passes; `apply` never runs on stale;
two commits racing on one generation: exactly one applies when the guard
serializes and the first bumps the generation; a restarted (serialized and
parsed) plan rechecks identically.
