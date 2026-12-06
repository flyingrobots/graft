---
title: "G7.5 insufficient-history handling"
legend: SURFACE
cycle: SURFACE_g7-5-insufficient-history
---

# G7.5 insufficient-history handling

Issue: flyingrobots/graft#159. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Historical coverage and binding selection"). Builds on G7.1 to G7.4
([G7.4 packet](SURFACE_g7-4-feature-coverage.md)).

## Hill

A history claim the available continuity cannot support is refused with a
typed error, never answered. G7.4 produced the verdict (`satisfied`); G7.5
turns every non-answer into the contract's error code.

## Decisions

- New module `src/mcp/history-coverage-gate.ts`: `requireFeatureCoverage(assessor, request)`
  runs `assessFeature` and returns either `{ status: "covered", assessment }`
  or `{ status: "error", code, ... }`.
- Mapping:
  - assessed and satisfied: `covered`.
  - assessed and not satisfied: `INSUFFICIENT_HISTORY_COVERAGE` with `feature`,
    `shortfalls`, `scopeCompleteness`, `temporalCompleteness`, `stale`, `coverage`.
    A spatial shortfall of a feature requirement is also this code: the feature
    needs more than the binding covers. `INSUFFICIENT_SCOPE` stays for a caller
    scope exceeding authorization and is not produced here.
  - ambiguous: `HISTORY_BINDING_AMBIGUOUS` with `candidates`; never merged.
  - unavailable: `HISTORY_UNAVAILABLE` or `HISTORY_CORRUPT` (quarantine stays fail-closed).
  - none: `WORKSPACE_TRACKING_REQUIRED`.
- A paused binding that is sufficient is `covered` with `stale: true`; a paused
  binding is never turned into an error merely for being paused.
- Output is a fresh plain-data projection of named fields; stored or assessor
  extras are never echoed. Invalid requests throw as in G7.4.

## Acceptance criteria

1. Docs-only dead-symbol yields an error, never `covered`.
2. Gapped, unknown or late-starting coverage on a complete need yields `INSUFFICIENT_HISTORY_COVERAGE` naming the shortfall.
3. Sufficient coverage yields `covered`; paused stays `covered` and stale.
4. Ambiguous, unavailable, corrupt and none map to their codes; no `covered`.
5. Error shapes carry only protected fields, string IDs, no inherited fields; restart-stable and stable under concurrent assess/pause/update.

## Non-goals

Rename boundaries (G7.6), paused receipts (G7.7), tool adapters (G7.8).
