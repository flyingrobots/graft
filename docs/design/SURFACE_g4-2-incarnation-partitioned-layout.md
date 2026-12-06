# G4.2 - Incarnation-partitioned layout

Issue: flyingrobots/graft#131. Contract: "Incarnation-partitioned artifacts" in
`SURFACE_graft-managed-workspace-store.md`. Builds on G4.1 (artifact envelope,
`src/cache/artifact-envelope.ts`) and G1.5 (incarnation records,
`src/mcp/incarnation-records.ts`).

## Hill

Durable derived artifacts are stored physically under
`workspaces/<workspace-id>/incarnations/<incarnation-id>/cache/<kind>/<artifact-id>.json`
and every read and write also enforces an exact envelope match. A same-path
replacement gets a new incarnation, so it cannot reach the old directory; a
docs-only view cannot attach a source-wide artifact even when it exists.

## Decisions

- Both options of the contract are applied: the layout nests under the
  incarnation, and each access also checks the envelope with
  `checkArtifactAttach` against the caller's expected context. Layout alone
  would not stop a view or policy mismatch; the check alone would not give
  physical separation.
- Module `src/cache/incarnation-cache.ts`: `createIncarnationCache({ root })`
  with `put` and `get`. Storage reuses the record store (generation fencing,
  private modes, symlink refusal, quarantine); no new `node:path` import.
- Kinds: `outlines`, `documents`, `maps`. Any other kind is refused.
- Stored record: `{ envelope, payload }`, exact keys. `payload` is a JSON
  value. The reader rejects unknown fields and requires the envelope to parse,
  its IDs to equal the path's workspace and incarnation, and its `artifactId` to
  equal the file name; a record that fails is quarantined by the record store.
- Attach gate: the incarnation record must be `confirmed`
  (`canAttachDurableState`). Suspect, replaced, unknown, absent and quarantined
  incarnation records all refuse, for reads and writes. The result names the
  reason `incarnation-not-attachable`.
- `put` requires the envelope to match the expected context (so the write path
  is exact too) and is create-only: a second put of the same artifact id
  reports `exists` and keeps the first bytes. Concurrent puts resolve to one
  `created`.
- `get` returns `hit`, `miss` (`absent` or an attach mismatch reason, never a
  filtered result) or `quarantined`. Reads and writes use
  `failClosedOnQuarantine`, so a quarantined artifact is never silently
  recreated or reported absent.

## Acceptance criteria

- An artifact stored under incarnation A is not readable under incarnation B
  with the same workspace, view, path, size and mtime; the files live in
  different directories.
- A docs-view context cannot read a source-wide artifact by its id.
- After `replace`, the successor starts empty and the old artifact is refused.
- Artifacts survive a restart (fresh cache over the same root).
- Concurrent puts of one artifact create it once; concurrent puts of different
  artifacts all land.
- A quarantined artifact reads `quarantined` and is not recreated.
- Tampered records (wrong IDs, wrong file name, unknown fields) are refused.

## Non-goals

Cache policy and no-store modes (G4.3), revalidating snapshots (G4.4), epoch
invalidation (G4.5), aggregate provenance (G4.6), retention (G4.8), inspection
(G4.9).
