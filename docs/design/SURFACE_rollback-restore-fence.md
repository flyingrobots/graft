---
title: "Rollback restore fence"
legend: SURFACE
cycle: SURFACE_rollback-restore-fence
---

# Rollback restore fence

Issue: flyingrobots/graft#473. Extends
[SURFACE_g8-9-migration-completion.md](SURFACE_g8-9-migration-completion.md).

## Hill

A crash while `rollbackManagedStore` is restoring records never leaves an open
reporting the store current while records are back at the older shape, and an
opener that stalled inside `apply` cannot leave migrated records behind a
completed rollback.

## Decisions

- The journal gains phase `rolling-back`. Rollback writes it (compare-and-set)
  before touching any record. `openManagedStore` refuses on it regardless of the
  marker. Order: journal `rolling-back`, restore records, journal `rolled-back`,
  marker back to `from`.
- A retry of rollback treats `rolling-back` as unfinished: it restores again
  (idempotent) and completes.
- A stale opener read the journal as `begun`, stalls in `apply`, and writes
  migrated records after the rollback finished. Its marker compare-and-set then
  fails (rollback always rewrites the marker). On that conflict the opener
  re-reads the journal and, if it shows this step as `rolling-back` or
  `rolled-back`, restores the journaled backups before retrying, which then
  refuses. Residual window: an opener that lost the race and a third opener
  that began a new forward migration after `resumeAfterRollback` can interleave;
  the journal compare-and-set keeps the marker and journal single-winner.
- Quarantined records fail closed in the restore, as before.

## Acceptance criteria

1. A crash after some records are restored and before the journal says
   rolled-back leaves an open refused; a retry completes the rollback. Tested at
   each restore step; fails on main.
2. A stale opener paused in `apply` during a completed rollback leaves records
   at their pre-migration state, with `resumeAfterRollback` on and off.
3. The `rolling-back` journal shape rejects unknown fields.

## Non-goals

The rollback versus opener ordering from #466; fencing `apply` writes of
arbitrary steps beyond restoring journaled backups.
