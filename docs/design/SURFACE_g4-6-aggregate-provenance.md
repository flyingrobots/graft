# G4.6 - Aggregate provenance

Issue: flyingrobots/graft#135. Contract: "Cache And History Visibility" in
`SURFACE_graft-managed-workspace-store.md`. Builds on G4.1 (envelope inputs are
the path-level provenance), G4.3 (policy cache) and G4.5 (epoch cache).

## Hill

An aggregate artifact (workspace map, index) is served only after its recorded
path-level inputs are checked against the requester's current view: a path the
requester may no longer see is filtered out when the aggregate was recorded as
path-partitioned, and the aggregate is regenerated (a miss) when safe filtering
cannot be demonstrated. A changed input never filters; it regenerates.

## Decisions

- Module `src/cache/aggregate-provenance.ts`: `createAggregateCache` wraps an
  `EpochCache` and stores aggregates under the `maps` kind. The envelope is
  unchanged; its `inputs` are the provenance.
- Two recorded shapes, written inside the epoch payload:
  - `partitioned`: `{shape, entries: [{path, fact}]}`; the producer asserts
    each fact derives from its own path only. Entry paths must equal the
    envelope's input paths exactly (a path with no fact carries `null`).
  - `opaque`: `{shape, value}`; the fact mixes inputs, so it cannot be filtered.
- `get` takes a `check` with `allows(path)` and `currentSnapshot(path)`. Each
  input is judged once, in canonical order, after the cache read has resolved
  (no await follows the judgement). Results are copied as plain booleans and
  snapshots; the caller's object is never re-read.
  - any allowed input whose current snapshot differs or is gone: miss
    `input-changed` (same-path replacement cannot reuse old facts);
  - all inputs allowed and unchanged: hit, `filtered: false`;
  - some input denied, `partitioned`: hit with only the allowed entries,
    `filtered: true`. No count or path of omitted entries is returned;
  - some input denied, `opaque`: miss `not-separable`.
  Denied paths are never snapshotted.
- Output is a fresh named-field projection (`status`, `filtered`, `aggregate`);
  facts are deep-copied, so mutating a result cannot affect later reads.
- A stored payload that is not a well-formed aggregate matching its envelope
  inputs is a miss `malformed-payload` (regeneration is always safe). Epoch
  and policy quarantines still fail closed and pass through.
- `put` copies the caller's envelope and aggregate once into plain data,
  validates them strictly (unknown, inherited and non-string fields rejected)
  and only the copies go down. No new `node:path` import.

## Acceptance criteria

- A docs-only view never receives source-wide facts (view mismatch miss, and a
  narrowed check drops them); a same-path replacement regenerates.
- Partitioned aggregates filter by path and reveal nothing about omitted
  entries; opaque aggregates regenerate instead of filtering.
- Stale epoch, restart, malformed payload, and concurrent reads behave as above.

## Non-goals

Truth-aware partial/insufficient reporting (G4.7), a directory-enumeration
watermark for newly added paths (producer concern, G4.4/G3 callers), retention
(G4.8), inspection (G4.9).
