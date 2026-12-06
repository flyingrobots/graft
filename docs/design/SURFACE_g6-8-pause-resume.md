---
title: "G6.8 pause/resume"
legend: SURFACE
cycle: SURFACE_g6-8-pause-resume
---

# G6.8 pause/resume

Issue: flyingrobots/graft#153. Contract: "History lifecycle and availability"
and "Slice 3A" in [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).
Builds on G6.1 bindings (which already carry `pause`/`resume` primitives),
G6.5 activation (maintenance registration, fenced binding read, journal) and
the G5.5 consent authority.

## Hill

An operator can pause a managed binding at any time and history stays readable
and frozen. Resume restarts maintenance only when consent is valid at the
moment of resume, the maintenance registration is intact, and a current
tracking plan is presented against the binding's current state. Restarts and
concurrent callers neither lose a pause nor resume twice.

Goalpost exit gate (remains true): a docs-only managed binding can be
activated, updated, paused, queried while frozen, and automatically paused when
authority expires.

## Decisions

- Module `src/mcp/pause-resume.ts`, `createPauseResumeService({ root, now })`
  with `pause`, `resume`, `reconcile` and `status`. It owns no new storage.
- `pause` needs no plan or approval: stopping maintenance only reduces
  authority. It is idempotent, preserves readable history (query reports
  `frozen` with the stored watermark), and never overwrites a stronger pause
  reason (G6.1 rule). A quarantined binding fails closed.
- `resume` runs inside `MutationJournal.execute`. The fence resource is the
  binding record (`history-binding/<ws>/<hb>`), read as its record generation.
  The plan is "current" when it is unexpired (journal check), is a `track`
  plan for the binding's workspace, and was prepared against the binding's
  present generation. Any pause, update or renewal after the plan was built
  advances the generation and makes the plan `FENCE_STALE`.
- Inside `apply`, consent is rechecked at resume time through the G5.5
  authority (never trusted from before the pause). A revoked, absent or
  unreadable authority refuses; a revoked authority never resumes. The binding
  write itself is a compare-and-set against the fence generation, so a
  concurrent pause between check and write wins and the resume aborts. G6.1
  `resume` already fences consent again after the write and re-pauses on a
  concurrent revoke.
- Resume also requires an intact maintenance registration. Absent or
  quarantined registrations refuse (fail closed): a binding that resumed
  without maintenance would claim `active` while nothing maintains it.
- Resume refuses `corrupt` and `unavailable` bindings and a lapsed authority
  (G6.1). A renewed `authorityExpiresAt` may be supplied.
- Resuming an already active binding is a no-op committed result.
- `reconcile` runs the journal's startup reconcile with a probe: a prepared
  resume whose binding is now active and readable is `applied`; a binding still
  paused is `not-applied`; absent, quarantined or unreadable is `indeterminate`.
- All reads of binding and maintenance records fail closed on quarantine.

## Acceptance criteria

1. Pause keeps history readable, frozen, with the watermark; maintaining false;
   survives restart; repeated and concurrent pauses leave one paused state.
2. Resume with a valid authority, a current track plan and intact maintenance
   makes the binding active and maintaining; replay of the same key returns the
   stored result.
3. Consent is rechecked on resume: revoked authority refuses and leaves the
   binding paused.
4. A plan built before a later pause/update, an expired plan, a non-track plan
   and a plan for another workspace are refused.
5. Concurrent resumes of one key apply once; resume racing pause never leaves
   an active binding that lost the pause.
6. Quarantined binding or maintenance record fails closed; absent maintenance
   refuses.
7. Restart over a prepared resume reconciles to committed or aborted;
   indeterminate is quarantined.
8. Exit gate remains true.

## Non-goals

Maintenance runner (G6.6, G6.7), purge, exclude/include, public tools and CLI,
repo-local stores.
