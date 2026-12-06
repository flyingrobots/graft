# G3.6 - file_outline

Issue: flyingrobots/graft#126. Builds on G3.2 (`safeReadOpenedRoot`, #122) and
G3.3 (workspace-routed `safe_read`, #123); sibling of G3.7 (`graft_map`).
Contract: "Coherent source snapshots" in `SURFACE_graft-managed-workspace-store.md`.

## Hill

A holder of a `workspace-read` capability on a view can ask for the parser
outline of one file beneath that view. The daemon observes the file through
the opened root, outlines exactly the bytes it observed, then observes the file
again. If the second observation differs, the result says `stable: false` and
carries no outline; it never presents symbols for bytes it cannot vouch for.
Nothing is cached and nothing is written to the target.

## Decisions

- `outlineOpenedRoot(root, path, options)` in `src/operations/opened-root-outline.ts`.
  One observation drives policy, UTF-8 check, parser outline and basis digest.
  Policy is the same `evaluatePolicy` used by `safe_read`; a refused path
  (banned, binary, secret) is refused with the policy reason and no basis.
  Policy size thresholds do not refuse: an outline is the projection large
  files already get.
- Unstable-read detection: after outlining, the file is observed a second time
  and the SHA-256 of the bytes compared. A difference, or a second observation
  that now refuses, yields `stable: false`, no outline and no basis. There is
  no retry. The re-observation is injected through the opener, so tests use a
  deterministic seam rather than timing.
- Opener refusals become refused results carrying only the code; any other
  failure is a bug and propagates.
- The outline is returned as a fresh plain-data projection (named fields only,
  nested children rebuilt), never the parser's class instances.
- `outlineThroughWorkspaceView` in `src/daemon/workspace-routed-outline.ts`
  reuses the G3.3 gates: view scope must provably contain the file, the
  workspace root is bound for the grant, and the incarnation is read before and
  after (a change discards the result). Receipt rule `workspace-routed-outline`.
  The result is marked `source: "current-snapshot"`.
- Output shapes are closed: strict guards reject unknown fields, inherited
  fields and non-string ids.

## Acceptance criteria

- Positive: two workspaces in one multi-root grant each outline a file; no
  `.graft` appears in either target; receipts are per workspace and name the
  rule.
- Denial: no capability, unbound workspace, out-of-view or glob-scoped path,
  replaced/quarantined incarnation: refused before any byte is read.
- Policy-refused and non-UTF-8 files return refusals without basis; an
  unsupported language returns an empty outline with its reason.
- Unstable: a file rewritten between the two observations is `stable: false`
  with no outline; an unchanged file is stable with a basis equal to the file's
  digest.
- Concurrency: outlines racing a rewriter each return either a stable outline
  whose basis equals some real file state, or `stable: false`.

## Non-goals

Durable cache (G4), MCP tool wiring, historical outlines, range reads.
