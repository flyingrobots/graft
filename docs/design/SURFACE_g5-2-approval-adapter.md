---
title: "G5.2 approval adapter"
legend: SURFACE
cycle: SURFACE_g5-2-approval-adapter
---

# G5.2 approval adapter

Issue: flyingrobots/graft#140. Contract: "Generic plan/commit protocol" and
"Tracking authorization" in `SURFACE_graft-managed-workspace-store.md`.
Builds on G5.1 (`operation-plan.ts`), G5.3 (precondition engine) and the G1.3
record store.

## Hill

A host approval authorizes exactly one reviewed plan, once. A token for another
plan, operation, workspace, incarnation, scope or audience, an expired token, a
forged token, or a replayed token never authorizes a commit, including after a
restart.

## Decisions

- New module `src/mcp/approval-adapter.ts`. A host-issued token is
  `gat1.<base64url claims>.<base64url HMAC-SHA256>`. The host holds a secret key
  (at least 32 bytes) and calls `issueApprovalToken`; "host-confirmed approval"
  is the host issuing a token after the user confirms. Graft never mints one on
  its own.
- Claims, strict (an unknown or missing field is `APPROVAL_MALFORMED`): `v`,
  `tokenId` (32 hex, random), `planDigest`, `operation`, `workspaceId`,
  `incarnationId`, `scope`, `audience`, `issuedAt`, `expiresAt`.
- `approve(plan, token)` checks, in order: shape, signature (constant time),
  plan freshness, token expiry, then that each claim equals the plan and the
  adapter. Plan fields compared: `planDigest`, `operation`, `workspaceId`,
  `incarnationId`, `plan.approval.scope`, and `audience` against both
  `plan.approval.audience` and the adapter's configured audience. Mismatches are
  reported as sorted field names (values are never echoed).
- The plan digest already covers the effects (target and write-target sets), so
  binding the digest binds the exact resource set.
- Replay protection: after every check passes, the adapter creates one record
  `approvals/<tokenHash>.json` by compare-and-set from generation 0, where
  `tokenHash` is the first 32 hex of SHA-256 of `tokenId`. The record holds the
  hash, plan digest and consumption time, never the token or the key. The CAS
  loser (or any later presenter, or a restarted process) gets
  `APPROVAL_REPLAYED`. A quarantined consumption record fails closed as
  `APPROVAL_STATE_UNREADABLE`.
- Single use is strict: a retry after a crash needs a fresh token. Duplicate
  state is prevented by the G5.4 idempotency key, not by token reuse.
- The result is `{ ok: true, approvalId }` (`approvalId` = tokenHash, for the
  journal receipt) or `{ ok: false, reason, fields? }`.
- Key rotation, token revocation lists and signing algorithms other than
  HMAC-SHA256 are out of scope. The clock is injected.

## Non-goals

Wiring into the commit path (callers compose `approve`, `guardedCommit` and
`execute`), consent receipts (G5.5), filesystem grants (a token is not a
capability), pruning old approval records.

## Acceptance

Valid token approves once; second presentation, a concurrent presentation and a
presentation after restart (new adapter over the same store) are replayed, and
exactly one of N concurrent presentations wins. Each of digest, operation,
workspace, incarnation, scope and audience mismatch is refused and consumes
nothing. Expired token, expired plan, tampered claims, wrong key, malformed and
unknown-field tokens are refused. A refused token is still usable for the right
plan afterward. Quarantined consumption record fails closed.
