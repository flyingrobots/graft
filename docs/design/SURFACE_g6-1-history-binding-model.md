---
title: "G6.1 history-binding model"
legend: SURFACE
cycle: SURFACE_g6-1-history-binding-model
---

# G6.1 history-binding model

Issue: flyingrobots/graft#146. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("History Bindings", "Binding model", "History lifecycle and availability",
"Live bindings do not store `off`"). Builds on the G1.6 record repositories
([SURFACE_g1-6-record-repositories.md](SURFACE_g1-6-record-repositories.md)).

## Hill

A docs-only managed binding can be activated, updated, paused, queried while
frozen, and automatically paused when its authority expires, and the state
survives a restart and concurrent writers.

## Decisions

- New module `src/mcp/history-binding.ts` over `repositories.historyBindings`.
  It owns the field schema that G1.6 left opaque.
- The stored record is the contract's binding example plus `schemaVersion`,
  an optional `authorityExpiresAt` (ISO-8601), and `pauseReason`
  (`operator | authority-expired | corruption`) on paused bindings.
- Stored lifecycle is only `active | paused`; stored availability is
  `readable | unavailable | corrupt`. `none` is the absence of a record and is
  reported by `query`, never stored. Invalid lifecycle/availability pairs
  (`active` + `corrupt`) are refused by the guard, so such a record
  reads back as `quarantined` (reported in memory; the file stays in place for G6.9 to quarantine).
- Expiry is evaluated against an injected clock and enforced on every read
  path (`query`) and every mutation. A lapsed binding is written as paused
  (reason `authority-expired`) with availability and watermark kept.
- `update` (watermark and coverage) applies only to an `active` binding with
  `readable` availability and never moves the watermark backwards.
- `resume` needs a readable binding and an authority that has not expired; a
  renewed `authorityExpiresAt` may be supplied. Corrupt bindings cannot resume.
- Mutations are read-modify-write with the record generation as the
  compare-and-set and a bounded retry, so concurrent writers lose nothing and
  a pause is never undone by a racing update.
- `markCorrupt` turns `active + corrupt` into `paused + corrupt`.
- `query` returns `absent` (tracking required), `readable` (with `frozen`
  true when paused, plus the watermark), `unavailable`, `corrupt` or
  `quarantined`.

## Acceptance criteria

1. Activate stores a binding that reopens from a fresh store; a malformed or
   invalid record is refused; a second activation conflicts.
2. Update advances watermark and coverage; a stale (older) watermark and an
   update on a paused binding are refused.
3. Pause keeps history readable; query reports it frozen with the watermark;
   resume restores active.
4. Past `authorityExpiresAt`, query and update pause the binding
   automatically, durably, with reason `authority-expired`; resume with a
   lapsed authority is refused.
5. Corruption pauses and marks corrupt; unavailable is distinct from absent.
6. Concurrent updates and pauses lose nothing; state survives restart.

## Non-goals

Per-binding store enforcement (G6.2), track plans (G6.3), store
initialization (G6.4), transactional activation (G6.5), maintenance (G6.6-7),
corruption quarantine of provider stores (G6.9), public tools.
