# G2.7 - Repository discovery boundaries

Issue: flyingrobots/graft#117. Contract: "Workspace resolution outcomes" and
"Repository discovery stays inside the grant" in
`SURFACE_graft-managed-workspace-store.md`; roadmap row G2.7. Builds on the
handles of G2.5 (`src/operations/opened-resource.ts`) and the path validator of
G2.3.

## Hill

Given what a session is authorized to hold, Graft resolves it to exactly one of
four outcomes, and never learns, uses or discloses anything above or outside
that authorization. Knowing a workspace id grants nothing.

## Decisions

- New module `src/daemon/repository-discovery.ts`: a pure resolver over an
  injected `DiscoveryProbe` port. The port answers one question: "what Git
  marker, if any, is at this candidate directory?" It carries no host path in
  its answers. Real filesystem probing sits behind G2.6 and is a non-goal.
- Outcomes (`kind`): `host-declared-workspace`, `authorized-discovered-git-workspace`,
  `scoped-directory-workspace`, `object-only-operation`.
- Candidates are walked from the requested directory (default: the root) up to
  the opened root, nearest first. The requested directory goes through
  `checkRootRelativePath`; a traversal spelling is refused with
  `PATH_OUTSIDE_ROOT` before the probe runs.
- The walk stops at the opened root. It continues above it only for the number
  of levels the grant names in `metadataAbove` (default 0). The count must be a whole number from 0 to 64; any other value, including `Infinity` or `NaN`, is refused with `InvalidDiscoveryGrantError` before any probing. The probe is never
  called for an unauthorized candidate.
- A `.git` directory, or a `.git` file whose git dir lies inside the grant
  (submodule), yields a discovered Git workspace located by a root-relative
  locator (or `above:N`), never a host path.
- A `.git` file whose common directory is external (linked worktree) yields a
  Git workspace only when the grant sets `commonDirAccess: true`. Otherwise
  the outcome is a scoped-directory workspace with reason
  `linked-worktree-common-dir-unauthorized`; it does not claim Git identity.
- No repository found within the grant yields a scoped-directory workspace with
  reason `no-repository-in-grant`. The outcome is identical whether or not a
  repository exists above the root, so a docs-only grant cannot detect or
  disclose the parent.
- A scoped-directory workspace is keyed by its root id (`scoped:<rootId>`) and
  a Git workspace by its locator. The resolver is stateless, so a later
  broader grant produces a different outcome; nothing merges them silently.
  Explicit merge/rebind is a later slice.
- Host-declared workspaces: the host declares `(holder, workspaceId)` and
  receives an opaque declaration id. Resolution is by `(holder, declarationId)`
  only; another holder, an unknown id, or a bare workspace id resolves to
  nothing. No discovery probe runs. Declarations are in memory: after a
  restart they are gone and the host must declare again (fail closed).
- A file-object grant is object-only: it reuses `objectOnlyReceiptFields`, never
  calls the probe, and invents no workspace. A host declaration may bind it to
  a known workspace instead.
- Bare repositories and nested repository walks beyond the authorized root are
  out of scope.

## Acceptance criteria

- A docs-only grant resolves to scoped-directory with the same outcome whether
  or not a parent repository exists; the probe is never asked above the root.
- A grant with `metadataAbove` may discover a repository above its root and no
  further than the granted levels.
- A linked worktree without `commonDirAccess` is scoped-directory, with it is Git.
- A file object yields an object-only receipt and zero probe calls.
- Host declaration ids resolve only for the declaring holder; they do not
  survive a restart; knowing a workspace id alone resolves nothing.
- Traversal spellings in the requested directory are refused before probing.
- Concurrent resolutions with different latencies do not interfere.

## Playback questions

- Can a scoped result tell its caller that a parent repository exists? No.
- Can a workspace id alone open anything? No.
- Does a restart change a discovery result? No (stateless); it does drop host
  declarations by design.

## Non-goals

Race-safe real probing and mount/symlink policy (G2.6). Registry consultation
and merge/rebind. Bare repositories. Receipts wiring beyond the object-only
fields already built in G2.5.
