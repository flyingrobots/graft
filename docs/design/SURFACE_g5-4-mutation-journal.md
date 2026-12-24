---
title: "G5.4 mutation journal"
legend: SURFACE
cycle: SURFACE_g5-4-mutation-journal
---

# G5.4 mutation journal

Issue: flyingrobots/graft#142. Contract: "Crash-consistent mutation
semantics" in `SURFACE_graft-managed-workspace-store.md`. Builds on the G1.3
record store (#105) and the G5.1 plan identity (#139).

## Hill

Retrying a commit cannot duplicate state, a reviewed plan cannot run against a
resource whose generation moved, and a restart during commit yields either a
reconciled result or quarantine, never an unrecorded partial outcome.

## Decisions

- New module `src/mcp/mutation-journal.ts` over `RecordStore`. One record per
  idempotency key at `journal/<operationId>.json`; `operationId` is
  `mut_` + first 32 hex of SHA-256(idempotency key), so the key maps to exactly
  one record and one compare-and-set decides every race.
- Record: `{ operationId, idempotencyKey, planId, planDigest, fence:
  { resource, generation }, state, attempts, result?, reason? }` with state
  `prepared | committed | aborted | quarantined`.
- `execute({ idempotencyKey, plan, fence, apply })` runs: refuse a stale plan
  (G5.1 `checkPlanFresh`) and a stale fence; write `prepared` (CAS from the
  observed generation); re-check the fence; run `apply`; write `committed` with
  the JSON result. A failed fence re-check or a thrown `apply` writes `aborted`.
- Replay: same key and same `planDigest` on a `committed` record returns the
  stored result and does not call `apply`. Same key with a different digest is
  `IDEMPOTENCY_KEY_REUSED`. A `prepared` record returns `IN_PROGRESS` (a
  concurrent or crashed attempt); `aborted` may be retried (attempts + 1);
  `quarantined` is refused with `OPERATION_QUARANTINED`.
- Concurrency: two executes of one key race on the CAS create; the loser
  re-reads and reports replay or in-progress, and `apply` runs once. Executes of
  different keys on one resource are serialized by the fence: the caller's
  `apply` advances the fenced resource generation, so the second sees
  `FENCE_STALE`.
- Fence: `fenceReader(resource)` is injected; the journal compares, it does not
  own resource state.
- `reconcile(probe)` at startup: for each `prepared` record the injected probe
  returns `applied` (with result, record becomes `committed`), `not-applied`
  (record becomes `aborted`) or `indeterminate`/throws (record becomes
  `quarantined`). Corrupt journal records are quarantined by the store and
  reported; reconcile never guesses. Consumers share the journal directory, so
  each passes `owns(fenceResource)`: a prepared record on a resource it does not
  own is neither probed nor changed. A consumer whose operations can be live while
  it recovers passes `exclusive(record, settle)`: the re-read, probe and verdict
  write run inside its lock, and a record whose lock is busy stays prepared and is
  reported `pending`; its caller must reconcile again later. A commit that finds its
  record already settled by recovery returns the settled record. When the commit wins instead, between recovery's
  re-read and its verdict write, `reconcile` throws `RecordGenerationConflictError`;
  the commit's record stands and calling `reconcile` again works. `apply` can ask `ctx.stillPrepared()` under the same lock.
- The clock is injected.

## Non-goals

Approval (G5.2), precondition rechecks (G5.3), consent (G5.5), the concrete
`apply` bodies and probes of each operation (later slices wire them).
Journal pruning of old records is not in this slice.

## Acceptance

Positive commit; replay without second apply; key reuse with another plan
refused; stale plan and stale fence refused with no apply; concurrent same-key
executes apply once; restart (fresh journal instance) over a prepared record
reconciles to committed, aborted or quarantine; crash between apply and commit
record is reconciled by probe; quarantined key refuses; corrupt record
quarantined.
