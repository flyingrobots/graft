# G2.9 - Scoped control-plane disclosure

Issue: flyingrobots/graft#119. Contract: "Resource-scoped control plane" and
"Receipts" in `SURFACE_graft-managed-workspace-store.md`; roadmap row G2.9.
Builds on G2.1 sessions, G2.2 capabilities (`visibleResources`), G2.8 views and
the G2.10 redaction posture.

## Hill

A narrow session can ask for status and a resource list and learns only what its
grants cover. It cannot enumerate parent roots, unrelated resources, or how many
resources it was not shown.

## Decisions

- `ControlPlaneDisclosure` (`src/daemon/control-plane-disclosure.ts`) is the
  daemon-side redaction layer. A `ResourceDirectory` holds the resources the
  daemon knows (`add`); it is host-populated and never reaches a caller.
- `status(credential, resource)` requires `workspace-read` + `status` on that
  exact resource (G2.2). Unknown resource, unknown ID and not-granted return
  the same `not-granted`; a malformed request returns `invalid-request` without
  consulting the directory.
- Status shapes: `workspace` gives `{kind, id, root: null, rootDisclosure:
  "redacted"}`; `view` gives the same plus the view ID, the workspace ID (as in
  G2.10) and the `visibilityContext` from G2.8; `history-binding` gives
  `{kind, id}`. No shape carries a host path, a parent root or a count.
- `list(credential)` returns only resources `visibleResources` exposes
  (`registry-list` or `registry-admin`), as `{kind, id}` entries only: a listed
  view does not name its parent workspace, and the result has no total,
  omitted or hidden-count field. A `workspace-read` grant alone lists nothing.
- Output shapes are closed. `assertDisclosureShape` rejects any unknown field,
  and tests apply it to every result.
- Everything is derived per call from the live grant, so a restart (fresh
  instances, same grants re-attached) reproduces results and a revoked or
  expired grant loses disclosure immediately. Calls are synchronous with no
  await, so concurrent callers each see only their own grant.

## Acceptance criteria

- A docs-only view grant gets view status with no workspace root, and cannot
  get workspace status, list the workspace or learn sibling views.
- Knowing IDs without a credential, or with an unrelated grant, discloses
  nothing, and unknown and not-granted are indistinguishable.
- A lister sees only covered resources; the result carries no count of the rest.
- A holder of `registry-admin` sees all; a revoked grant sees nothing.
- Concurrent calls from different grants stay isolated; a fresh instance
  reproduces results.

## Non-goals

MCP tool wiring of `workspace_status`/`workspace_list_opened` (those report
daemon binding state, not grant-scoped resources), object handles and path
traversal (G2.5 to G2.7), persistence of the directory, explain-operation (G3.9).
