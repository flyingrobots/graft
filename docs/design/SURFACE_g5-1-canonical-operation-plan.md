# G5.1 - Canonical operation plan

Issue: flyingrobots/graft#139. Contract: "Generic plan/commit protocol" and
"Canonical identity and plan encoding" in `SURFACE_graft-managed-workspace-store.md`.

## Hill

A plan is an immutable, deterministically encoded value. Its digest covers
the operation, preconditions, exact resource targets, effects, expiry, and
residual-record disclosure. A reviewed plan cannot be applied to a different
resource set, and an expired or altered plan is stale.

## Design

Module `src/contracts/operation-plan.ts`, pure (no I/O, clock injected).

- `buildOperationPlan(input)` validates and canonicalizes (targets and
  retained artifacts sorted by UTF-8 bytes and deduplicated; timestamps in
  canonical ISO form), then computes
  `planDigest = "sha256:" + hex(SHA-256(deterministic-CBOR(plan minus planDigest, planId, approval)))`
  and `planId = deriveTypedId("operationPlan", ...)` from that digest.
- `serializeOperationPlan` / `parseOperationPlan`: full plan to canonical
  CBOR and back. Parse recomputes the digest and rejects any mismatch, so a
  plan read back after a restart is byte-identical or refused.
- `checkPlanFresh(plan, now)`: expired plans return `OPERATION_PLAN_STALE`.
- `verifyPlanTargets(plan, actual)`: exact set equality of resource targets;
  any extra or missing target returns `OPERATION_PLAN_STALE`.
- Destructive operations (`purge-history`, `forget`, `prune`, `relink`,
  `delete-target`) must carry an explicit `residualRecords` array (empty means
  "none remain"); each record states kind, retention and absolute-path
  exposure.
- The approval object is excluded from the digest, per the contract; binding
  an approval to the digest is G5.2.

## Non-goals

Approval validation (G5.2), precondition rechecks (G5.3), journal, idempotency
and reconciliation (G5.4), consent records (G5.5), cache prune (G5.6). The
retry/restart exit-gate clauses belong to G5.4; this slice supplies the
byte-stable plan identity they key on. There is no shared mutable state, so
concurrency tests are replaced by determinism tests (same plan built in any
input order and re-parsed yields one digest).

## Acceptance

Digest is invariant under input ordering and parse round-trip; changes with any
covered field (and not with approval); targets mismatch, expiry and tampering
are refused; destructive plans without residual disclosure are rejected.

## Entry-point and shape rules

- `parseOperationPlan` is the only entry point for a plan that crossed a
  process or storage boundary. `checkPlanFresh` and `verifyPlanTargets` trust
  the `OperationPlan` object they receive and do not re-check the digest, so
  callers (G5.2, G5.3) must obtain plans from `buildOperationPlan` or
  `parseOperationPlan` only.
- Parse refuses unknown top-level and `effects` keys (`MALFORMED_PLAN`), so a
  plan is byte-identical on re-serialization or refused.
- `writeTargets` must be a subset of `targets`: approval binds to the reviewed
  target set, and a write outside it is `MALFORMED_PLAN`.
- Residual records are sorted on the full record and deduplicated; the digest
  does not depend on their input order or repetition.
- Preconditions and approval are depth-bounded; a cyclic or too deep value is
  `MALFORMED_PLAN`, never a thrown error.
