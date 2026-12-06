---
title: "G7.4 feature coverage requirements"
legend: SURFACE
cycle: SURFACE_g7-4-feature-coverage
---

# G7.4 feature coverage requirements

Issue: flyingrobots/graft#158. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Historical coverage and binding selection"). Builds on G7.1 selection,
G7.2 spatial completeness and G7.3 temporal coverage
([G7.3 packet](SURFACE_g7-3-temporal-coverage.md)).

## Hill

Every history feature declares the spatial and temporal coverage it needs, and
a feature is satisfied only when the selected binding's reported coverage meets
that need. A docs-only binding cannot satisfy a repository-wide dead-symbol
claim; a paused binding stays readable and visibly stale; ambiguous bindings
are never merged.

## Decisions

- New module `src/mcp/history-feature-requirements.ts` with a frozen catalog
  `{ feature -> { spatialClaim, temporalClaim, minSpatial, minTemporal } }`.
  Unknown feature names are refused; the catalog is looked up by own key only.
- Catalog:
  - `dead-symbol`, `never-referenced`: whole-workspace, full-history, complete + complete.
  - `structural-churn`: restrictable, full-history, complete + complete (contract: continuous coverage).
  - `symbol-history`, `file-history`: restrictable, windowed, partial + partial (the answer reports the shortfall).
- `assessFeature(assessor, request)` derives the claims from the feature, runs
  the G7.2/G7.3 assessor, and returns the assessment plus `requirement` and
  `satisfied`, with `shortfalls` naming `spatial` and/or `temporal`. Caller
  cannot override the claims. Non-assessed selections (ambiguous, none,
  unavailable) pass through unchanged and are never satisfied.
- `unknown` temporal completeness never satisfies a requirement.
- Reading a binding record that is quarantined is already fail-closed in G7.1
  (`unavailable`); nothing here weakens it.
- `INSUFFICIENT_HISTORY_COVERAGE` as an error is G7.5; here only the verdict.

## Acceptance criteria

1. Dead-symbol and never-referenced on a docs-only binding are not satisfied.
2. Dead-symbol on a whole-workspace, continuous, from-beginning binding is satisfied.
3. A gapped or unknown-continuity binding fails a complete temporal need.
4. Windowed features accept partial coverage; insufficient fails.
5. Paused binding: assessed, `stale`, satisfaction computed from frozen coverage.
6. Ambiguous bindings: no merge, not satisfied.
7. Unknown features, unknown request fields and non-string IDs are refused;
   results contain only protected fields. Stable across restart and
   concurrent assess/pause/update.

## Non-goals

Error surfacing (G7.5), rename boundaries (G7.6), paused receipts (G7.7), tool adapters (G7.8).
