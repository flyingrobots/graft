# G4.7 - Truth-aware filtering

Issue: flyingrobots/graft#136. Contract: "Query rules and completeness" in
`SURFACE_graft-managed-workspace-store.md`. Builds on G4.6 (aggregate
provenance), whose `filtered` flag this slice turns into a completeness verdict.

## Hill

A filtered aggregate is never presented as globally complete. A caller states
what claim it is making: a claim that needs the whole scope (a dead-symbol or
"never referenced" conclusion) receives `insufficient` when any input was hidden
from the requester; a claim that is honest over a restricted scope receives the
filtered aggregate labelled `partial`. Only an unfiltered aggregate is
`complete`.

## Decisions

- Module `src/cache/truth-aware-filtering.ts`: `createTruthAwareCache` wraps an
  `AggregateCache`; `put` delegates unchanged. G4.6 results are untouched.
- `get(context, artifactId, check, claim)`; `claim` is exactly `"whole-scope"`
  or `"restricted-scope"`, read once as an own data value; anything else is a
  `TypeError` thrown before the cache is touched.
- Results are fresh named-field projections:
  - G4.6 hit, `filtered: false`: `{status: "complete", aggregate}`.
  - G4.6 hit, `filtered: true`, `restricted-scope`: `{status: "partial", aggregate}`.
  - G4.6 hit, `filtered: true`, `whole-scope`: `{status: "insufficient", reason: "partial-scope"}`.
    The filtered aggregate is dropped, not returned.
  - G4.6 miss `not-separable`: `{status: "insufficient", reason: "not-separable"}`
    for either claim (the fact mixes hidden inputs; no honest restriction exists).
  - Other misses and quarantines pass through as `{status: "miss", reason}` /
    `{status: "quarantined", quarantinePath, reason}`; quarantine still fails closed.
- `insufficient` carries no count, path or entry of what was hidden, so it is
  indistinguishable between "one path hidden" and "all paths hidden".
- Aggregates are deep-copied again, so a result cannot alias the inner cache's
  copy. No new `node:path` import and no store access of its own (read-only).

## Acceptance criteria

- A docs-only view never receives a source-wide aggregate labelled complete,
  and a whole-scope claim over it is `insufficient`, not empty-but-complete.
- Restricted-scope claims get `partial` with only the allowed entries.
- Same-path replacement still regenerates; quarantine passes through.

## Non-goals

Historical `temporalCompleteness` (history tools), wiring into a public tool,
retention (G4.8), inspection (G4.9).
