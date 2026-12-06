---
title: "G1.7 migration scaffold"
legend: SURFACE
cycle: SURFACE_g1-7-migration-scaffold
---

# G1.7 migration scaffold

Issue: flyingrobots/graft#109. Contract:
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Migration invariants"). Builds on the G1.3 record store
([SURFACE_g1-3-atomic-record-store.md](SURFACE_g1-3-atomic-record-store.md)).

## Hill

Opening the managed store detects its format version, refuses a major this
build does not know, and finishes or resumes an interrupted migration at
startup, with old state recoverable until commit. No real migration ships;
G8.9 adds those.

## Decisions

- New module `src/mcp/store-migration.ts` over `RecordStore`. Two records:
  `store/version.json` (`{ major, minor }`) and
  `store/migration-journal.json`.
- Detection: absent marker is a fresh store and is initialised at the current
  major with no steps. Same major, any minor: compatible. Older major: needs
  migration. Newer major, a malformed marker or a quarantined marker: refused
  (`StoreVersionRefusedError`), nothing is touched.
- A migration step has `from`, `to = from + 1`, an id, the record paths it may
  rewrite, and an idempotent `apply`. The registry of steps must form a
  contiguous chain to the current major or opening is refused.
- Journaled shell, per step: (1) write the journal as `begun` with the step
  and a backup (generation and data) of every declared record; (2) run
  `apply`; (3) write the marker at `to`; (4) write the journal `committed`.
  The backup stays in the journal until the next migration replaces it.
- Recovery at open: a `begun` journal with the marker still at `from` re-runs
  the step (steps are idempotent); with the marker already at `to` it only
  commits the journal. A journal naming a step this build does not know is
  refused. A step that throws leaves the journal `begun` so the next open
  retries.
- Concurrency: journal and marker writes are compare-and-set. A conflict
  restarts detection, so concurrent openers converge on one final state.
  A step may run more than once, hence idempotence.
- Journal and marker shapes reject unknown fields.

## Acceptance criteria

1. Fresh store gets a marker at the current major; reopen is a no-op.
2. A newer major and a malformed marker are refused and left untouched.
3. An older major migrates through the chain, committing the journal.
4. Failure or crash after `begun` (before and after the marker write) is
   completed by a fresh store instance at next open; backup holds old data.
5. Concurrent openers all resolve, with the marker at the target major.
6. A missing step in the chain refuses without changing anything.

## Non-goals

Real migrations, rollback command, repo-local migration, identity-version
migration, public tools or CLI.
