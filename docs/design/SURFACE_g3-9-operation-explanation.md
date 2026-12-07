# G3.9 - Operation explanation

Issue: flyingrobots/graft#129. Contract: "Receipts" and "Receipt retention" in
`SURFACE_graft-managed-workspace-store.md`; roadmap row G3.9. Builds on G2.1
sessions, G2.5 opened resources, G2.8 views, G2.9 disclosure and G2.10 receipts.

## Hill

A caller holding the credential that was issued a receipt can ask why that one
operation was allowed and learn only what its live grant still covers. There is
no global "last operation": the receipt ID names the operation, and the answer
is derived through the same authorization and redaction rules as every other
control-plane answer.

## Retention contract (answers the packet's V1 questions)

- Default TTL: 15 minutes per receipt, configurable by the host. Capacity is
  bounded (default 1024); the oldest records are evicted first.
- Bodies are session-only: held in daemon memory, never written to disk. A
  restart forgets them, and an unknown ID explains nothing.
- Redaction at rest: the stored record is a named-field projection that carries
  no host path at all. The authorized view root that the live receipt shows is
  not retained.
- Receipt IDs are bound to the issuing grant. They stay valid only while that
  grant is live. Forgetting or releasing the resource the receipt named (an
  opened handle released, a view no longer held) makes the explanation refuse.
- Explanation reads the retained record and re-authorizes against live state.
  It does not reconstruct from audit data. A host-declared workspace has no
  live resource to re-check, so that scope is gated only by grant liveness and
  the receipt-to-grant binding.
- A stored record that fails closed-shape parsing explains nothing
  (not-granted); it never throws.

## Decisions

- `ReceiptLedger` (`src/daemon/operation-explanation.ts`) records receipts.
  `ReceiptIssuer` takes an optional `ledger` and records each receipt it
  issues. The ledger copies the receipt into a fresh frozen record (null-prototype
  objects, named fields); it never keeps the caller's object.
- `OperationExplainer.explain(credential, receiptId)`: authenticate (refusal
  reasons as elsewhere), then an unknown, expired, foreign-grant or
  not-retained ID all give the same `not-granted`. It then re-checks that the
  grant still covers the named resource (view via `WorkspaceViewRegistry.describe`,
  root or object via `OpenedResourceTable.resolve`) and returns `not-granted`
  otherwise. Everything is synchronous, so no await can invalidate a check.
- Output is a closed, fresh projection: `receiptId`, `operationId`,
  `resourceScope`, `workspaceId` (or null), `viewId` (or null), `authorizedBy`
  (`grantId`, `rule`, `decision`), `runtime`, `redaction`, `resolution`,
  `retention` (`durability: "session-only"`, `expiresAtMs`). `assertExplanationShape`
  rejects unknown, inherited and non-string-ID fields.
- Read only: the explainer never mutates the ledger or any store.

## Acceptance criteria

- The issuing credential explains its receipt and the result names the grant,
  rule and resource scope that authorized it.
- A different grant, an unknown ID, an expired record and a record lost to
  restart are indistinguishable (`not-granted`).
- A revoked or expired grant is refused; a released handle or lost view
  capability refuses.
- No explanation carries a host path, view root, workspace root or credential.
- Output shapes are closed and fresh (mutating a result never changes a later one).

## Non-goals

MCP tool and CLI wiring of `workspace_explain_operation`, durable retention,
audit-data reconstruction, fact-source/cache detail.
