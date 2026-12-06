# G3.7 - Current-snapshot graft_map

Issue: flyingrobots/graft#127. Builds on G2.6 (`BeneathRootOpener`, #116), G3.2
(`safeReadOpenedRoot`, #122) and G3.3 (workspace-routed `safe_read`, #123).
Contract: "Coherent source snapshots" in `SURFACE_graft-managed-workspace-store.md`.

## Hill

A holder of a `workspace-read` capability on a view can map a directory beneath
that view: the daemon enumerates it through the opened root, reads each file
once through the same opener, policy and projection as `safe_read`, and returns
the files plus a directory-enumeration watermark. If any directory changed
while the map ran, the result says so; it never claims a coherent snapshot it
did not observe. Nothing is cached and nothing is written to the target.

## Decisions

- Directory listing is a new optional `BeneathRootOpener.listBeneath(dir)`.
  The G2.6 adapter implements it on Linux and macOS with the same anchored
  traversal as file opens (directory opened `O_NOFOLLOW|O_DIRECTORY`; macOS
  `O_NOFOLLOW_ANY` plus the `F_GETPATH` location check). An opener without it
  refuses with `TRAVERSAL_UNSUPPORTED`. Entries that are symlinks or special
  files are reported as kind `other` and never followed or read.
- A listing carries a watermark: `sha256` over the directory's device and inode
  and its sorted `kind:name` entries. A replaced directory therefore differs
  even with the same names.
- `mapOpenedRoot(root, directory, limits)` in `src/operations/opened-root-map.ts`
  walks breadth first in sorted order. Bounds: `maxDepth`, `maxEntries`,
  `maxFiles`; hitting one sets `truncated` and names which. Each file is read
  once by `safeReadOpenedRoot`; per-file refusals stay per-file results.
- After the walk every listed directory is listed again. A differing
  watermark (or a listing that now refuses) puts the directory in
  `unstable`, and `stable` is false. There is no retry; the caller may re-map.
  The aggregate `watermark` is a digest of the per-directory watermarks.
- `mapThroughWorkspaceView` in `src/daemon/workspace-routed-map.ts` reuses the
  G3.3 gates: view scope must provably contain the directory
  (`scopeAuthorizes`, fail closed on globs and excludes), the workspace root is
  bound for the grant, and the incarnation is read before and after (a change
  discards the result). Receipt rule `workspace-routed-map`; the receipt
  names that rule, and the map result carries `source: "current-snapshot"` so
  it cannot be read as historical.
- The directory is workspace-root-relative; the empty string names the root.
- Output shapes are closed: strict guards reject unknown fields, inherited
  fields and non-string ids.

## Acceptance criteria

- Positive: a two-workspace multi-root grant maps each, neither target gains
  `.graft`, watermarks and receipts are per workspace.
- Denial: no capability, unbound workspace, out-of-view directory, glob view,
  replaced/quarantined incarnation: all refuse before any listing.
- Symlinks and special files appear as `other` and are not read.
- Stability: a directory changed between walk and re-check is reported
  `unstable`; the injected change is a deterministic seam, not a sleep.
- Concurrency: maps racing a file adder/remover each return either
  `stable` with a watermark equal to some real directory state, or `unstable`.
- Restart: a fresh daemon over the same records maps again after rebinding;
  the old credential is refused; the watermark of an unchanged tree is equal.
- Unsupported opener refuses.

## Non-goals

Durable caching (G4), historical maps, MCP tool wiring, parser outlines of
file contents beyond what `safe_read` projects, glob scope evaluation.
