---
title: "G7.2 spatial completeness"
legend: SURFACE
cycle: SURFACE_g7-2-spatial-completeness
---

# G7.2 spatial completeness

Issue: flyingrobots/graft#156. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Query rules and completeness"). Builds on G7.1 binding selection
([SURFACE_g7-1-binding-selection.md](SURFACE_g7-1-binding-selection.md)) and the
G2.4 conservative scope algebra.

## Hill

A history answer states whether its spatial coverage is `complete`, `partial`
or `insufficient`, decided only from provable scope relations. Uncertainty
never rounds up.

## Decisions

- New module `src/mcp/history-scope-completeness.ts`, a pure function over
  `{ tracked, requested, claim }` plus `assessSelection`, which applies it to a
  G7.1 `BindingSelection`.
- Claim kinds: `restrictable` (a result that can be safely restricted to the
  intersection, such as a timeline) and `whole-workspace` (a conclusion about
  the entire repository, such as a dead symbol).
- `restrictable`: tracked `equivalent`/`contains` requested is `complete`;
  tracked `contained-by` requested or `overlaps` is `partial`; `disjoint` and
  `unknown` are `insufficient`.
- `whole-workspace`: `complete` only when both the tracked and the requested
  scope provably cover the whole workspace (root `""`, every path). Anything
  else, including a complete docs-only answer, is `insufficient`; a filtered
  aggregate is never presented as global.
- `insufficient` carries `code: "INSUFFICIENT_SCOPE"`. Output never includes
  scopes, paths or counts, so it discloses nothing hidden.
- A paused binding stays readable and the assessment carries `stale: true`
  from G7.1. Staleness is independent of spatial completeness.
- Ambiguous, unavailable and none selections pass through unchanged; they are
  never assessed or merged.
- Requests with unknown fields, or an invalid scope, are refused.

## Acceptance criteria

1. Each relation maps to the completeness above, for both claim kinds.
2. A docs-only query (docs-only binding, or docs request) for a whole-workspace
   claim is insufficient with `INSUFFICIENT_SCOPE`.
3. An unprovable (`unknown`) relation is insufficient.
4. A paused binding is assessed and marked stale.
5. Ambiguous overlapping bindings yield the ambiguity, never an assessment.
6. Results survive restart and are stable under concurrent assess and pause.

## Non-goals

Temporal coverage (G7.3), feature classification (G7.4), the
`INSUFFICIENT_HISTORY_COVERAGE` error (G7.5), tool adapters (G7.8).
