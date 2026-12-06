# G4.8 - Retention and budgets

Issues: flyingrobots/graft#137 (G4.8), flyingrobots/graft#511 (replace a
stale-produced artifact on a valid put after a floor raise). Builds on G4.2/G4.3
(incarnation and policy cache), G4.5 (epoch floors) and G5.6 (exact prune).
Contract: "Data Retention And Privacy" in `SURFACE_graft-managed-workspace-store.md`.

## Hill

Durable derived artifacts cannot grow without bound, outlive their TTL, outlive
an exclusion, or block a valid replacement. Admission is gated by budgets and
age; deletion stays a reviewed plan/commit, never an ad hoc delete.

## Decisions

- `src/cache/cache-retention.ts` adds `createRetainedCache` (wraps `EpochCache`)
  and `createCacheMaintenance` (read-only eviction planner).
- Limits: workspace budget (`retention.workspaceBudgetBytes`) and TTL
  (`retention.ttlDays`) come from the workspace metadata record; per-view and
  global budgets are host options. A quarantined metadata record fails closed
  (`quarantined`); a non-positive or non-finite limit is `retention-invalid`.
- Age: the retained layer wraps the payload as `{retainedAtMs, payload}` before
  the epoch layer, so envelopes and artifact IDs are unchanged. An artifact with
  no readable age is treated as expired (fail closed).
- `put` refuses `budget-exceeded` (naming the tier: view, workspace, global)
  when the stored bytes plus the new record exceed a limit. Puts in one process
  serialize on a queue so concurrent puts cannot jointly overshoot; budgets are
  soft across processes and maintenance reconciles them. The queue is keyed by the
  raw root string, so two spellings of one root (trailing slash, symlink) get
  separate queues; callers should pass one canonical root. Replacing an existing
  artifact counts only the size difference.
- `get` misses `expired` past TTL.
- Sensitive-file no-store already holds at G4.3 (`sensitive-input`); G4.8 does
  not weaken it, and maintenance also evicts any artifact whose input path is
  excluded now (`excluded-input`; default predicate `isConfidentialPath`).
- Maintenance never deletes. `plan` selects exact targets in priority order:
  excluded-input, stale-epoch (produced below its view floor or age unreadable),
  expired, then oldest-first until the view, workspace and global tiers fit
  (global counts every workspace, but only this incarnation's artifacts can be
  chosen). `planPrune` hands the exact target list to the G5.6 pruner, whose
  `PruneSelection` gains an exact `targets` filter (kind-qualified, since one
  envelope may be cached under two kinds). A quarantined floor or metadata
  record fails closed.
- #511: `IncarnationCache.put` and `PolicyCache.put` accept an optional
  `replaceStale(existingPayload)` predicate. On an existing artifact it replaces
  at the observed generation only when the predicate holds; a lost race
  re-evaluates against the new record. The epoch layer passes "produced epoch
  below the floor read for this put, or unrecorded". The floor only rises, so
  that decision cannot become wrong. Read paths stay side-effect free.
- Outputs are fresh named-field projections; caller context and payload are
  copied once (epoch layer) and never re-read.
- No new `node:path` import.

## Acceptance criteria

- Put at epoch 2, raise floor to 3, put the same artifact at epoch 3: hit with
  the new payload (#511). A non-stale existing artifact still returns `exists`.
- Each tier refuses when over budget and admits when under; concurrent puts
  cannot overshoot a limit.
- An artifact past TTL (or with unreadable age) misses `expired`.
- Maintenance selects excluded, stale, expired, then oldest-over-budget targets
  and the pruner deletes exactly them; it deletes nothing itself.
- Quarantined metadata/floor fails closed; mis-keyed records are rejected.

## Non-goals

Inspection surfaces (G4.9), inline eviction on put, cross-incarnation deletion,
cross-process budget locking.
