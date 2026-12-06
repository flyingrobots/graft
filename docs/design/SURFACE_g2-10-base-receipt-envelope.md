# G2.10 - Base receipt envelope

Issue: flyingrobots/graft#120. Contract: "Receipts" in
`SURFACE_graft-managed-workspace-store.md` (invariant 9, `operation-receipt` in
`schemas/graft-workspace-store-slice0.contract.json`, `receiptRedactionVectors`).
Builds on G2.1 sessions, G2.2 capabilities, G2.5 opened resources, G2.7
resolution and G2.8 views.

## Hill

Every authorized operation can emit one base receipt that names its resource
scope, visibility context, runtime, authorizing grant ID, redaction posture and
how the workspace or object resolved. A receipt never invents a workspace, and
never discloses more than the caller's grant allows.

## Decisions

- `ReceiptIssuer` (`src/daemon/receipt-envelope.ts`) authenticates the
  credential, then builds a receipt. A refused credential or a view the grant
  does not hold yields `{ok: false, reason}` and no receipt fields, so a
  receipt cannot be used to probe IDs.
- Envelope fields: `schemaVersion: 1`, `receiptId` (`rct_` + 128 random bits,
  unguessable), `operationId` (caller supplied), `resourceScope`,
  `workspace`, `workspaceView`, `incarnation`, `visibilityContext`, `policy`
  (`decision`, `rule`, `grantId`), `runtime`, `redaction` (always `"host-paths-redacted"`: host paths outside the grant are redacted; `workspaceView.root` is the absolute authorized view root, the grant root joined with the view root), `resolution`.
- `forView`: `resourceScope` is `workspace-view`. The visibility context comes
  from the live `WorkspaceViewRegistry.open`. The workspace ID is disclosed (it
  is part of the contract vector); the workspace root never is: `root: null`,
  `rootDisclosure: "redacted"`. The view root is shown (the grant holds it).
  No git common dir, history path or GRAFT_HOME field exists on the type.
- `forObject`: an object handle gives the object-only receipt from
  `objectOnlyReceiptFields`: `workspace`, `workspaceView`, `incarnation` and
  `visibilityContext` are `null`; no fake workspace.
- `forResolution`: maps a G2.7 `WorkspaceResolution` to the receipt. A scoped
  directory outcome is an `opened-root` scope with no workspace and the
  reason; a discovered workspace discloses no locator; a host declaration
  discloses the declared workspace ID only, under a `declared-workspace` scope.
- `forResolution` checks that the authenticated grant holds the opened root
  (or object) a receipt names, via `OpenedResourceTable.resolve`; a miss,
  a foreign holder and an unknown ID all give the same `not-granted`. A
  `host-declared-workspace` ID is host-trusted: the host, not the client,
  makes that declaration, and no table here can verify it.
- `operationId` and `rule` are caller strings copied verbatim; callers must
  not put credentials in them (no length or charset bound yet).
- `runtime` is supplied by the host (`daemon`, `in-process`,
  `in-process-fallback`). Receipts carry the grant ID, never the credential.
- Receipts are in-memory values; retention and `explain-operation` are later
  slices.

## Acceptance criteria

- A view receipt carries the view's visibility context and the grant ID, and
  matches the `receiptRedactionVectors` redaction.
- Knowing a view ID (no credential, unrelated grant) yields no receipt.
- A docs-only view receipt contains no parent workspace root or repository
  path anywhere in its serialization.
- An object handle yields an object-only receipt with null workspace.
- Receipt IDs are unique under concurrent issue; a fresh issuer after restart
  reproduces identical receipts apart from `receiptId`.
- A receipt for a revoked or expired grant is refused.

## Non-goals

Receipt persistence, `explain-operation`, fact-source, cache, source-snapshot
and storage detail beyond the object-only storage, G2.9 redacted status.
