---
title: "G7.6 historical rename boundaries"
legend: SURFACE
cycle: SURFACE_g7-6-rename-boundaries
---

# G7.6 historical rename boundaries

Issue: flyingrobots/graft#160. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Historical rename boundaries"). Builds on G7.1 selection, G7.2 spatial
completeness, G7.3 temporal coverage and G7.4 feature requirements.

## Hill

A rename or copy lineage is cut at the first point where it leaves the
authorized scope. The result never names the hidden former path, never reveals
that a particular hidden path exists, and never carries a count of omitted
entries. The timeline is marked partial.

## Decisions

- New module `src/mcp/history-rename-boundary.ts`, pure and synchronous:
  `truncateLineage({ lineage, view, tracked, isDenied? })`.
- `lineage` is newest-first. Each segment is `{ path, from?, through? }`: the
  path as it existed during that span (coverage points as in G7.3). A rename
  or copy is the step between adjacent segments.
- A segment is authorized only when its path (as it existed then) is provably
  inside both `view` (the request view) and `tracked` (the binding's scope),
  and `isDenied(path)` (the current deny/content policy) does not deny it.
  Proof reuses `scopeAuthorizes`; anything not provable (globs, excludes,
  invalid scope) is not authorized. A throwing or non-boolean `isDenied`
  denies.
- Walk newest to oldest and stop at the first unauthorized segment. Every older
  segment is dropped, even if it would be authorized again, so lineage is never
  stitched across a hidden hop.
- Result: `{ segments, timeline: "complete" | "partial" }`. `partial` iff any
  segment was dropped. No other field, so no hidden count, path or reason.
  When the newest segment is itself unauthorized the result is empty and
  partial, identical to any other truncation.
- Input crosses a trust boundary: it is snapshotted from own data properties
  (accessors, inherited and unknown fields refused), validated, and returned
  as fresh plain objects holding only protected fields. Non-string paths and
  paths failing root-relative checks are refused. At most 4096 segments.

## Acceptance criteria

1. `src/private.ts -> docs/example.ts` seen through a `docs/` view yields only
   the `docs/example.ts` segment, partial, with no `src/` path anywhere in the
   result.
2. A fully visible lineage is complete and unchanged.
3. Authorized-again segments after a hidden hop are dropped.
4. The tracked scope bounds lineage the same way as the view.
5. Deny policy truncates; a throwing policy denies.
6. Unprovable scopes authorize nothing.
7. Results carry no count and the same shape whether one or many segments were
   hidden.
8. Unknown, inherited, accessor and non-string fields are refused; the caller's
   object is not re-read after validation and is never mutated.

## Non-goals

Wiring into tool adapters (G7.8), reading git renames, error surfacing (G7.5),
paused receipts (G7.7).
