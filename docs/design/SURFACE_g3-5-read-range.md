# G3.5 - read_range

Issue: flyingrobots/graft#125. Builds on G3.2 (`safeReadOpenedRoot`, #122),
G3.3 (workspace-routed `safe_read`, #123) and mirrors G3.6 (`file_outline`,
#126). Contract: "Coherent source snapshots" in
`SURFACE_graft-managed-workspace-store.md`.

## Hill

A holder of a `workspace-read` capability on a view can read a bounded line
range of one file beneath that view. The daemon observes the file through the
opened root, cuts the range from exactly the bytes it observed, then observes
the file again. If the second observation differs, the result says
`stable: false` and carries no content; it never returns lines for bytes it
cannot vouch for. Nothing is cached and nothing is written to the target.

## Decisions

- `readRangeOpenedRoot(root, path, range, options)` in
  `src/operations/opened-root-range.ts`. The range is validated before any read:
  `start` and `end` must be safe integers, `start >= 1` and `start <= end`,
  otherwise the result is refused with `INVALID_RANGE` and nothing is opened.
  The caller's range is read once into locals.
- One observation drives policy, UTF-8 check, the cut and the basis digest.
  Policy is the same `evaluatePolicy` as `safe_read`; a banned, binary or secret
  path is refused with the policy reason and no basis. Size thresholds do not
  refuse: a range is the bounded escape hatch for large files.
- The cut reuses `readRange` (250-line cap, clip to end of file). A range that
  starts past the last line is refused `INVALID_RANGE` with no basis. A
  truncated range reports `truncated: true` and reason `RANGE_EXCEEDED`.
- Unstable-read detection as in G3.6: a second observation whose SHA-256
  differs, or that now refuses, yields `stable: false`, no content, no basis.
  No retry. The re-observation goes through the opener, so tests use a
  deterministic seam.
- Opener refusals become refused results carrying only the code; any other
  failure propagates.
- `readRangeThroughWorkspaceView` in `src/daemon/workspace-routed-range.ts`
  reuses the G3.3 gates (view scope must provably contain the file, the root is
  bound for the grant, incarnation read before and after). Receipt rule
  `workspace-routed-range`. Result is marked `source: "current-snapshot"`.
- Output shapes are closed: the strict guard rejects unknown, inherited and
  non-string-ID fields. Results are fresh named-field projections.

## Acceptance criteria

- Positive: two workspaces in one multi-root grant each return a range; no
  `.graft` in either target; receipts are per workspace and name the rule.
- Denial: no capability, unbound workspace, out-of-view or glob-scoped path,
  replaced or quarantined incarnation: refused before any byte is read.
- Invalid ranges, policy-refused and non-UTF-8 files are refused with the
  reason and no basis.
- Truncation at 250 lines and clipping at end of file are reported.
- Unstable: a file rewritten between observations is `stable: false` with no
  content; an unchanged file is stable with a basis equal to its digest.
- Concurrency: ranges racing a rewriter each return either a stable range
  whose basis equals some real file state, or an unstable result.

## Non-goals

Durable cache (G4), MCP tool wiring, historical ranges, changing the legacy
`readRange` projection.
