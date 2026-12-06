---
title: "G1.4 workspace registry"
legend: SURFACE
cycle: SURFACE_g1-4-workspace-registry
---

# G1.4 workspace registry

Issue: flyingrobots/graft#106. Roadmap:
[SURFACE_graft-managed-workspace-store-roadmap.md](SURFACE_graft-managed-workspace-store-roadmap.md)
(G1.4). Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Storage layout", "Slice 1"). Builds on the G1.3 record store
([SURFACE_g1-3-atomic-record-store.md](SURFACE_g1-3-atomic-record-store.md)).

## Hill

A trusted local caller can create, reopen, list and quarantine workspace
metadata records under Graft home, across process restarts, without
touching any target repository.

## Decisions

- New module `src/mcp/workspace-record-registry.ts` (the G1.1
  `workspace-registry.ts` is untouched). It stores every record through
  the G1.3 record store, so it inherits atomic writes, generation fencing,
  private modes and corrupt-record quarantine.
- Directories are ID-only: `workspaces/<workspace-id>/metadata.json`.
  A workspace id must match `ws_` + lowercase base32 (at least 26 chars);
  anything else is refused before any path is built. Paths and display
  names never appear in a storage path.
- The registry accepts an already-derived workspace id. Deterministic id
  derivation (CBOR + installation id) is not in this slice.
- Metadata is `schemaVersion 1` with: `workspaceId`, `displayName`,
  `canonicalRoot`, optional `gitCommonDir`, `sanitizedRemotes`,
  `incarnationId`, `historyBindingIds` (references only), `storage`,
  `createdAt`, `lastObservedAt`, `retention`. A record carrying
  `recordState`, `exclusionPolicy`, `historyStoreId`, `history` or
  `trackingAuthorization` fails validation, so history lifecycle fields
  cannot be persisted here. The metadata `workspaceId` must equal its
  directory id.
- `create` is create-only: a second create for the same id returns
  `exists` and never overwrites. `get` returns the record or `absent` /
  `quarantined`. `list` reads every ID-named directory and reports
  records and quarantined entries; non-ID entries are ignored.
- `quarantine(id, reason)` moves a record aside under the record lock
  (new record-store `quarantine` method) and the workspace then reads as
  `absent`; the evidence file stays on disk.

## Acceptance criteria

1. Create then reopen from a fresh registry returns the same metadata.
2. Duplicate create keeps the first record.
3. Unsafe or non-ID ids are refused and create nothing.
4. Metadata with history lifecycle fields, or a mismatched id, is refused.
5. A corrupt metadata file is quarantined on read and reported by list.
6. Explicit quarantine hides the record and preserves its bytes.
7. Concurrent creates of one id yield exactly one `created`.
8. Nothing is written outside the Graft home root.

## Non-goals

Id derivation, incarnation posture (G1.5), views, bindings, exclusions
(G1.6), migration (G1.7), public tools or CLI (G1.8).
