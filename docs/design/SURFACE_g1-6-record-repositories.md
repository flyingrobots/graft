---
title: "G1.6 record repositories"
legend: SURFACE
cycle: SURFACE_g1-6-record-repositories
---

# G1.6 record repositories

Issue: flyingrobots/graft#108. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Storage layout"). Builds on the G1.3 record store
([SURFACE_g1-3-atomic-record-store.md](SURFACE_g1-3-atomic-record-store.md))
and the G1.2 ID codec.

## Hill

Later slices can create, reopen and inspect views, history-binding
references, the exclusion registry, consent receipts, operations and
observations through typed repositories at the contract's storage paths,
with no public tool or CLI mutation added.

## Decisions

- New module `src/mcp/record-repositories.ts` over `RecordStore`; paths
  follow the contract layout: `workspaces/<ws>/views/<wv>.json`,
  `workspaces/<ws>/history-bindings/<hb>.json`,
  `workspaces/<ws>/observations/<id>.json`, `operations/<op>.json`,
  `consent/<receipt>.json`, `exclusions/workspaces.json`.
- Every ID that reaches a path is validated first: typed IDs through
  `decodeTypedId` with the expected kind; receipt and observation IDs
  (no codec kind yet) must match `^[a-z][a-z0-9_]{2,127}$`. Nothing else
  reaches path construction.
- Each record carries its own ID(s); the guard rejects a record whose
  stored IDs differ from its path (a renamed or copied file is quarantined,
  not trusted).
- Receipts are append-only: `create` only, no update. Other kinds offer
  `create` (generation 0) and `update` (explicit expected generation).
- Exclusions are one record holding a list of excluded workspace IDs
  sorted and deduplicated; `include`/`exclude` helpers are compare-and-set
  on that record and idempotent.
- Reads surface the store's `absent | ok | quarantined` unchanged.
- Payload fields beyond identity are kept opaque (`unknown` JSON object);
  field schemas belong to the slices that own each lifecycle.

## Acceptance criteria

1. Each repository creates then reopens its record from a fresh store.
2. A malformed ID is refused before any file is touched.
3. A record whose stored ID differs from its path is quarantined.
4. A second create of the same record fails with a generation conflict;
   receipts cannot be updated.
5. Concurrent exclude of different workspaces loses none.
6. Nothing is written outside the Graft-home store root.

## Non-goals

Public tools or CLI, lifecycle semantics, schema evolution (G1.7), listing.
