---
title: "G1.5 incarnation records"
legend: SURFACE
cycle: SURFACE_g1-5-incarnation-records
---

# G1.5 incarnation records

Issue: flyingrobots/graft#107. Roadmap:
[SURFACE_graft-managed-workspace-store-roadmap.md](SURFACE_graft-managed-workspace-store-roadmap.md)
(G1.5). Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Incarnation and replacement detection"). Builds on the G1.3 record store
and the G1.4 workspace registry
([SURFACE_g1-4-workspace-registry.md](SURFACE_g1-4-workspace-registry.md)).

## Hill

A trusted local caller can create, reopen, inspect, transition and
quarantine incarnation records for a workspace, across process restarts,
and ask whether durable state may attach to an incarnation. Only a
`confirmed` incarnation allows attachment. No target repository is touched.

## Decisions

- New module `src/mcp/incarnation-records.ts`. Records live at
  `workspaces/<workspace-id>/incarnations/<incarnation-id>/metadata.json`
  (ID-only paths, `ws_` and `wi_` typed ids validated before any path is
  built) and go through the G1.3 record store.
- Record: `schemaVersion 1`, `workspaceId`, `incarnationId`,
  `incarnationStatus` (`confirmed | suspect | replaced | unknown`),
  `evidence { canonicalRoot, gitCommonDir?, repositoryFingerprint? }`,
  `previousIncarnationId?`, `statusReason?`, `createdAt`, `updatedAt`.
  Unknown fields are refused. Identity fields must equal the path ids.
- Posture changes are generation-fenced. Legal moves: `unknown` to any of
  the others; `confirmed` and `suspect` to any other status; `replaced` is
  terminal. A stale generation is refused, so two racing writers cannot
  both win.
- `canAttachDurableState` is true only for `confirmed`. `suspect` and
  `unknown` block durable attachment; `replaced` blocks it permanently.
  An absent or quarantined record blocks attachment too (fails closed).
- `replace(workspaceId, oldId, next)` marks the old incarnation `replaced`
  then creates the new one with `previousIncarnationId`. The two steps are
  not one atomic write, so the operation is resumable: if the old record is
  already `replaced` and the new one is absent, a repeat call finishes it.
  The new record is never `confirmed` unless the caller says so.
- `quarantine` moves one incarnation record aside (G1.3 `quarantine`); the
  incarnation then reads as absent and attachment is refused. The bytes stay
  on disk.
- Cache and history directories do not exist yet, so quarantining old
  caches on `replaced` is not implemented here; the refusal of attachment is
  the enforced behavior. Cache partitioning arrives with the slices that
  create caches.

## Acceptance criteria

1. Create then reopen from a fresh store returns the same record.
2. Duplicate create keeps the first record.
3. Malformed ids and records are refused and create nothing.
4. Only `confirmed` permits durable attachment.
5. Illegal transitions and stale generations are refused; `replaced` is final.
6. `replace` retires the old and creates the new; an interrupted replace
   can be completed by repeating it.
7. Quarantine hides a record, keeps its bytes, refuses attachment.
8. Concurrent creates yield one winner; concurrent transitions yield one
   winner.
9. A corrupt record is quarantined on read.

## Non-goals

Replacement detection heuristics, incarnation id derivation, cache
quarantine, workspace metadata `incarnationId` rewrite, public tools or CLI
(G1.8).
