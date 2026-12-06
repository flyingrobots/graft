---
title: "G5.5 consent authority records"
legend: SURFACE
cycle: SURFACE_g5-5-consent-authority
---

# G5.5 consent authority records

Issue: flyingrobots/graft#143. Contract: "Consent authority versus audit
receipts" and "Tracking Consent, Plans, And Authorization" in
`SURFACE_graft-managed-workspace-store.md`. Builds on G1.6 record repositories
(#108), G6 history bindings, and the G5.4 journal pattern (#142).

## Hill

A binding is backed by a binding-authoritative consent record that is separate
from optional audit receipts. Revoking the authority fences and pauses every
binding that cites it, with no partial state across a restart. The authority
cannot be pruned while a binding exists, and residual audit receipts are
disclosed for plans.

## Decisions

- New module `src/mcp/consent-authority.ts`. Authority records live at
  `workspaces/<ws>/consent-authority/<ca_...>.json` via a new
  `consentAuthorities` repository; audit receipts stay in the existing
  append-only `consent/<receipt>.json`. The two never share a record.
- Authority record (strict, unknown fields rejected): `schemaVersion`,
  `consentAuthorityRecordId`, `workspaceId`, `incarnationId`,
  `trackingScopeId`, `grantedAt`, `state` (`granted | revoked`), `revokedAt`
  (present iff revoked). A parsed record that breaks the model reads as
  quarantined and is never trusted.
- Audit receipt (strict): `receiptId`, `workspaceId`,
  `consentAuthorityRecordId`, `recordedAt`, `retentionDays` (integer 1..3650),
  `containsAbsolutePaths: false`. Receipts are optional; a binding is valid
  without one.
- `grant` and `recordAudit` are idempotent for an identical retry (no second
  record) and refuse a differing record under the same ID.
- `verify(workspaceId, id)` returns `valid` or an invalid reason
  (`ABSENT | REVOKED | QUARANTINED`); anything not provably `granted` is invalid.
- `revoke` is compare-and-set on the record, idempotent, then pauses every
  binding of the workspace that cites it with the new pause reason
  `consent-revoked`. `reconcile(workspaceId)` repairs a crash between the two
  steps by pausing bindings whose authority is not valid.
- `createHistoryBindingService` accepts an optional consent gate; `activate`
  and `resume` refuse when the cited authority is not valid. `pause` takes an
  optional reason.
- `checkPrunable` refuses while any binding of the workspace cites the record.
  `residualRecords` lists a workspace's audit receipts in the plan's disclosure
  shape. `auditExpired` reports retention expiry. Physical deletion belongs to
  purge (G8.4), not here.

## Non-goals

Deleting records (G8.4 purge), public tools or CLI, the approval token (G5.2),
wiring into track activation (G6.5).

## Acceptance

Grant/get/reopen; idempotent retry; conflicting retry refused; concurrent
grants create one record; revoke pauses citing bindings and only those;
activate and resume refuse a revoked or absent authority; restart between
revoke and pause reconciles; unknown fields quarantined; prune refused while a
binding exists and allowed after none cites it; residual disclosure lists
receipts of that workspace only.
