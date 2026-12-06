# G4.5 - Capability-epoch invalidation

Issue: flyingrobots/graft#134. Contract: "Capability epochs" in
`SURFACE_graft-managed-workspace-store.md`. Builds on G4.1 (envelope, whose
digest binds scope and policy but deliberately not grant ID or epoch), G4.2/G4.3
(incarnation cache and policy cache) and G2.2 (capabilities and grants).

## Hill

A cached artifact is served only if it was produced under a grant epoch at or
above the view's epoch floor and is requested under one too. Revocation or
scope narrowing raises the floor; everything older is a miss, never a filtered
result, because input-provenance filtering is not proven until G4.6. Scope
narrowing and policy change already miss through the envelope digests; the
floor covers a same-scope revocation, where the digests are unchanged.

## Decisions

- Module `src/cache/capability-epoch.ts`: `createEpochCache` wraps a
  `PolicyCache`; `raiseFloor` is the host-side invalidation call.
- The producing epoch is stored in the artifact payload as
  `{grantEpoch, payload}`, so the envelope format and artifact IDs are
  unchanged and an artifact survives sessions.
- The floor is a durable per-view record under the incarnation's cache
  directory, `cache/epoch-floors/<view-id>.json`, with
  `{schemaVersion, workspaceId, incarnationId, workspaceViewId, minEpoch}`.
  It is read by key, so the guard checks the IDs inside it. It only rises:
  a lower value is refused (`floor-regression`), an equal value is a no-op.
  Concurrent raises serialize on the record generation and the higher wins.
- A quarantined floor record is not defaulted to 0: `put` and `get` return
  `quarantined`, because losing it would re-serve revoked artifacts.
- `get` misses `stale-epoch` when the requesting context's epoch is below the
  floor, or the artifact's producing epoch is below it; `put` refuses
  `stale-epoch` when the requesting epoch is below the floor. A stored payload
  that lacks a valid producing epoch is a miss `epoch-unrecorded`.
- Caller values (context, payload) are read once into plain copies and
  validated (typed IDs, non-negative safe-integer epoch, JSON data) before use;
  nothing is serialized from a caller object. Inherited fields and non-string
  IDs are rejected.
- A put already past the floor check when the floor rises still lands, but its
  producing epoch is below the new floor, so it is never served.
- No new `node:path` import. Deleting stale artifacts is retention (G4.8).

## Acceptance criteria

- A docs view never gets source-wide facts, and a same-path replacement does
  not reuse old artifacts (G4.2 tests still pass through the new wrapper).
- Raising the floor makes older artifacts miss with no payload returned;
  artifacts produced at or above the floor keep serving.
- A stale requesting grant epoch misses and cannot put.
- The floor survives restart; it never lowers; concurrent raises converge on
  the maximum; a put racing a raise is never served afterwards (latch seam).
- A quarantined floor, or a floor record with foreign IDs, fails closed.

## Non-goals

Provenance filtering (G4.6), deletion (G4.8), deriving epochs from grants
(G2/G6 own that), durable-grant revocation epochs (G6.7).
