# G2.8 - Stable workspace views

Issue: flyingrobots/graft#118. Contract: "Stable workspace view identity" in
`SURFACE_graft-managed-workspace-store.md`; roadmap row G2.8. Builds on the G2.2
capabilities (`src/daemon/resource-capabilities.ts`), the G2.3 normalizer
(`src/contracts/workspace-scope.ts`) and the typed ID codec
(`src/identity/id-codec.ts`).

## Hill

A workspace view has a durable ID derived only from the workspace ID and its
normalized scope descriptor. Grant, epoch, policy and session data never enter
the ID. They live in a `visibilityContext` that is produced only for an
authenticated caller holding a `workspace-read` capability on that exact view.

## Decisions

- `deriveWorkspaceViewId(workspaceId, scope)` returns
  `wv_` + base32 of SHA-256 of the canonical CBOR of
  `["graft-workspace-view", 1, workspaceId, normalizedScope]`. It matches the
  `stableViewVectors` in `schemas/graft-workspace-store-slice0.vectors.json`.
  It rejects a non-`ws_` ID and any scope that fails G2.3 normalization, and
  it is pure, so a daemon restart reproduces it.
- Equivalent spellings of one scope (rule order, duplicates) give one ID.
  A different workspace, root, include or exclude gives a different ID.
- `WorkspaceViewRegistry` is a daemon-side, in-memory map from view ID to
  `{workspaceId, scope}`. `define` is idempotent. `open(credential, viewId)`
  authenticates, then requires a `workspace-read` `status` capability naming
  `{kind: "view", id}`. Unknown view and not-granted both return
  `not-granted`, so the answer does not reveal whether an ID exists. A view
  grant never reveals the parent workspace ID or scope to a caller without
  that exact capability; `open` returns the workspace ID only with a granted
  view.
- `visibilityContext` is `{grantId, grantEpoch, scopeDigest, policyDigest}`.
  `scopeDigest` and `policyDigest` are `sha256:` hex digests of canonical CBOR.
  The policy is host-supplied (`setPolicy`) and changing it changes the
  digest, never the view ID.
- `isCurrent(credential, viewId, context)` rechecks everything: live grant,
  same grant ID, same epoch, capability still held, same scope and policy
  digest. Any mismatch is stale and refused.

## Acceptance criteria

- The derived ID equals the contract vector; reordering rules does not change it.
- Two grants with different epochs and one policy change yield one view ID and
  different `visibilityContext` values.
- Knowing a view ID, without a credential, with an unrelated grant, or with a
  grant on another view, opens nothing and discloses nothing.
- A docs-only view grant cannot open or learn the parent workspace.
- A revoked, expired or narrowed grant makes a held context stale.
- A fresh registry (restart) derives the same IDs; old contexts need a live grant.
- Concurrent opens by several grants return per-grant contexts and one ID.

## Non-goals

Durable capabilities (G6.7), redacted status wiring (G2.9), receipts (G2.10),
object handles and path traversal (G2.5 to G2.7), persistence of definitions.
