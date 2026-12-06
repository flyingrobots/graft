---
title: "G7.3 temporal coverage"
legend: SURFACE
cycle: SURFACE_g7-3-temporal-coverage
---

# G7.3 temporal coverage

Issue: flyingrobots/graft#157. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Historical coverage and binding selection"). Builds on G7.1 binding
selection ([packet](SURFACE_g7-1-binding-selection.md)) and G7.2 spatial
completeness (`src/mcp/history-scope-completeness.ts`).

## Hill

A history answer reports how much of the requested time the selected binding
covers (`temporalCompleteness`), together with the binding's `basis`, start
(`from`), `through` and `continuity`, independently of `scopeCompleteness`.
A paused binding stays readable and visibly stale; ambiguous bindings are still
never merged.

## Decisions

- New pure function `assessTemporal({ coverage, claim, from?, through? })` in
  `src/mcp/history-temporal-coverage.ts`; the selection assessor calls it for
  the one selected binding and adds `temporalCompleteness` and `coverage`
  (`basis`, `from?`, `through?`, `continuity`) to an `assessed` result.
- Request gains an optional `temporal` object `{ claim, from?, through? }`.
  `claim` is `"windowed"` (the answer is about a time window) or
  `"full-history"` (dead-symbol, churn, "never referenced": the whole history).
  Absent `temporal` means `full-history`, the strictest reading. Unknown fields
  and non-string or malformed points are refused.
- Result values follow the contract: `complete | partial | insufficient | unknown`.
  - `continuity: "unknown"` gives `unknown`; `"gapped"` gives at most `partial`
    (a gap may or may not touch the window, and that is unprovable).
  - Only `continuous` coverage can be `complete`.
  - `full-history`: `complete` needs no coverage `from` (an absent `from` means
    coverage starts at the beginning of history) and a known `through`; a
    coverage `from` makes it `partial`.
  - `windowed`: coverage must provably contain the window. A provably disjoint
    window is `insufficient`; a provable overlap is `partial`; points that
    cannot be ordered are `unknown`. A request without `from` asks for the
    beginning of history; without `through`, the latest the binding has.
- Points compare only when provable: two `observedAt` values order by time;
  two commits are comparable only for equality (Graft has no commit graph here).
  Anything else is `unknown`, never `complete`.
- Spatial and temporal results never feed each other. A complete scope with
  gapped history is `complete` + `partial`.
- Staleness is unchanged from G7.1 (`stale` for a paused binding).

## Acceptance criteria

1. Continuous coverage from the beginning answers a full-history claim
   `complete`; a coverage `from`, a gap, or unknown continuity does not.
2. A window inside coverage is `complete`, an overlapping one `partial`, a
   disjoint one `insufficient`, an unorderable one `unknown`.
3. Basis, from, through and continuity are reported from the selected binding.
4. Temporal and spatial results are independent (each can be complete while
   the other is not).
5. A paused binding is still assessed and `stale`; ambiguous bindings return no
   completeness fields.
6. Output rejects unknown request fields and non-string points; results are
   stable across restart and concurrent assess, pause and coverage update.

## Non-goals

Feature-to-requirement classification (G7.4), the `INSUFFICIENT_HISTORY_COVERAGE`
error (G7.5), rename boundaries (G7.6), paused receipts (G7.7), tool adapters
(G7.8).
