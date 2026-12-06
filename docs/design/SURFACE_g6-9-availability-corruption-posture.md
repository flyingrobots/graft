---
title: "G6.9 availability and corruption posture"
legend: SURFACE
cycle: SURFACE_g6-9-availability-corruption-posture
---

# G6.9 availability and corruption posture

Issue: flyingrobots/graft#154. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("History lifecycle and availability", failure table). Builds on G6.1
([SURFACE_g6-1-history-binding-model.md](SURFACE_g6-1-history-binding-model.md))
and G6.2 ([SURFACE_g6-2-per-binding-store.md](SURFACE_g6-2-per-binding-store.md)).

## Hill

A history binding is always in exactly one of three observable postures:
readable (possibly frozen), unavailable (recoverable), or paused/corrupt
(quarantined, operator-recovered). A record that breaks the binding model is
physically quarantined, and its loss never reads as "no binding".

## Decisions

- G6.1 reported a model-violating binding record as `quarantined` in memory and
  left the file in place. G6.9 moves it aside: the `historyBindings` repository
  validates the binding model on read, so the store quarantines the file under
  its lock after re-validation.
- Binding reads and creates fail closed on a quarantine sibling. A binding whose
  record was quarantined reads as `quarantined`, never `absent`, and its ID can
  not be re-activated over the quarantined copy, across restarts. Losing the
  record would otherwise turn a frozen or corrupt posture into
  "tracking required".
- `markReadable(key)` is the only way back from `unavailable`. It leaves
  lifecycle alone (a paused binding stays paused until `resume`), is a no-op on
  a readable binding, and refuses a corrupt binding. Corruption has no
  automatic recovery.
- `assess(key, probe)` applies a store health probe: `readable`,
  `unavailable` or `corrupt`. A probe that throws or returns anything else is
  treated as `unavailable` (fail safe, recoverable), never as `corrupt` and
  never as `readable`. The probe's verdict goes through the same compare-and-set
  mutations, so a racing corruption mark always wins over a readable verdict.
- Selection keeps `status: "unavailable"` for every binding that cannot serve
  history, but the code distinguishes cause: `HISTORY_UNAVAILABLE` for an
  unavailable binding, `HISTORY_CORRUPT` (a G6.9 addition to the G0.4 taxonomy,
  the contract's "specific corruption error") for corrupt and quarantined
  records. Neither falls through to a broader binding.

## Acceptance criteria

1. A model-violating binding record is moved aside on read; the next read, a
   restart, and a concurrent reader all report `quarantined`, and exactly one
   quarantine copy exists.
2. A quarantined binding ID cannot be re-activated, mutated, or read as absent.
3. `markReadable` restores `unavailable` to `readable` without changing
   lifecycle, and refuses corrupt.
4. `assess` maps probe verdicts and probe failures as above; a racing
   `markCorrupt` is never overwritten.
5. Selection returns `HISTORY_CORRUPT` for corrupt and quarantined bindings and
   `HISTORY_UNAVAILABLE` for unavailable ones.

## Non-goals

Provider-store repair or reconstruction, operator quarantine-release tooling,
public tools, background probing schedule.
