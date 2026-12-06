# G3.3 - Workspace-routed safe_read

Issue: flyingrobots/graft#123. Builds on G3.2 (`safeReadOpenedRoot`, #122),
G1.4 (`WorkspaceRecordRegistry`, `IncarnationRecords`), G2.8 (`WorkspaceViewRegistry`)
and G2.10 (`ReceiptIssuer`). Contract: `SURFACE_graft-managed-workspace-store.md`.

## Hill

A holder of a `workspace-read` capability on a workspace view can `safe_read` a
workspace-relative path. The daemon resolves view to workspace to incarnation,
reads through the opened root bound to that workspace, and returns a scoped
receipt naming the view, workspace, visibility context and incarnation. A
replaced, quarantined or unknown incarnation never serves a read.

## Decisions

- Module `src/daemon/workspace-routed-safe-read.ts`:
  `safeReadThroughWorkspaceView(deps, request, options)`. The request carries
  only `credential`, `viewId`, `path`, `operationId`. The workspace id is never
  client-supplied; it comes from the view definition.
- `WorkspaceRootBindings` is a daemon-side in-memory table
  `(grantId, workspaceId) -> {rootId, grantRoot}`. `bind` requires that the
  grant holds the opened root and that `grantRoot` is one of the grant's roots.
  It is not persisted: a restart drops it and the host binds again, like
  `HostDeclarationTable`. A workspace with no binding for the caller reads
  nothing.
- The receipt comes from `ReceiptIssuer.forView`, which gains an optional
  `grantRoot` on the request so a multi-root grant can name which of its roots
  the view sits under (it must be a member, else not-granted). The returned
  receipt adds `incarnation: {id, status}`; no host path other than the
  authorized view root appears.
- Incarnation gate: the workspace record (G1.4) names the current incarnation,
  whose record is read with fail-closed-on-quarantine. Absent, quarantined,
  mismatched or `replaced` refuses before any byte is read. `confirmed`,
  `suspect` and `unknown` allow the read because `safe_read` is an ephemeral
  current-state operation that attaches nothing durable (contract table); the
  status is in the receipt. The incarnation is re-read after the read; a change
  of id, status or generation refuses with `incarnation-changed`, so a result is
  never returned for an incarnation that stopped being current mid-read.
- View scope: the path must be provably inside the view scope
  (`scopeAuthorizes`, G2.4). Views the algebra cannot prove (globs, excludes)
  refuse every path (fail closed). The path is workspace-root-relative.
- Capability: the existing `workspace-read` `status` action authorizes the
  view; no new capability action is introduced here.
- No cache write, no `.graft` in the target, no promotion (G3.4).

## Acceptance criteria

- Positive: two workspaces under one multi-root grant read through their views,
  neither target gains `.graft`, each receipt names its own view, workspace,
  incarnation and authorizing grant.
- Denial: a view the credential has no capability for, an unbound workspace,
  an out-of-view path, and a sibling workspace are refused; refusals before the
  read issue no result.
- Incarnation: replaced refuses; quarantined (record moved aside) refuses;
  suspect reads and says so.
- Concurrency: reads race a writer (basis matches one version) and a transition
  to `replaced`; every result carries an incarnation that was current at its
  end.
- Restart: fresh registries over the same record store reproduce workspace,
  view and incarnation ids; the old credential is refused.
- Output shape is closed: unknown fields and non-string ids are rejected.

## Non-goals

Promotion of observations (G3.4), MCP tool wiring, a new capability action,
durable bindings, glob scope evaluation.
