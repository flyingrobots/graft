---
title: "G8.9 migration completion"
legend: SURFACE
cycle: SURFACE_g8-9-migration-completion
---

# G8.9 migration completion

Issue: flyingrobots/graft#171. Builds on the G1.7 scaffold
([SURFACE_g1-7-migration-scaffold.md](SURFACE_g1-7-migration-scaffold.md)) and
the "Migration invariants" and "Workspace identity algorithm" sections of
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).

## Hill

The managed store has a real v1 to v2 migration, records which identity
version its workspace IDs were derived with, can roll back the last migration
step on explicit operator request, and never merges workspaces, views,
bindings or history stores when an identity version changes.

## Decisions

- Store format major becomes 2. The v1 to v2 step (`identity-version-stamp`)
  creates `store/identity.json` (`{ identityVersion }`) at the identity version
  v1 stores were written with (1). Apply is idempotent: an existing valid
  record is left alone; a quarantined or malformed one fails closed.
- `IDENTITY_VERSION` is exported from the workspace registry and is the same
  constant `deriveWorkspaceId` hashes. A fresh store is stamped with it before
  its version marker is written.
- `openManagedStore` takes an optional `identityVersion`. When set, after
  settling it reads the identity record fail-closed and refuses: a missing
  record, a newer identity version (unknown to this build), and an older one
  (changing derived IDs needs an explicit rebind plan; nothing is rewritten
  or merged on open). `openGraftManagedStore` wires the real chain and the
  build's identity version.
- Rollback: `rollbackManagedStore` reverts the last journaled step. It restores
  each backed-up record (compare-and-set), removes records that did not exist
  before the step (new `RecordStore.remove`, compare-and-set under the record
  lock), moves the marker back to `from`, and writes the journal as
  `rolled-back`. Every stage is idempotent and a crash part-way converges
  forward on the next open (the journal is still `begun` or `committed`).
  Only the last step has a backup, so only it can be rolled back. Writes made
  to restored records after the commit are lost; this is an operator action.
  `remove` restarts a record's generation, so it is for restore callers that
  own the record's lifecycle.
- After a rollback, opening with a build that would migrate forward again
  refuses until the caller passes `resumeAfterRollback: true`, so a rollback
  is never silently undone.
- No-silent-merge: `planIdentityRebind` is a pure planner. Given the existing
  workspace IDs and old to new ID derivations it returns `rebinds` (unique,
  unoccupied targets) and `held` entries for a target claimed by two old IDs
  (`collision`) or by a different existing workspace (`occupied`). It never
  produces a merge. Plan shapes reject unknown fields and non-string IDs.
- The journal phase gains `rolled-back`; shapes still reject unknown fields.

## Acceptance criteria

1. A v1 store migrates to v2 with an identity record; reopen is a no-op;
   concurrent openers and a restart after a crash at each stage converge.
2. A fresh store gets the identity record and a v2 marker.
3. A newer or older identity version, a missing record and a quarantined
   record are refused with nothing changed.
4. Rollback restores backed-up records and the marker, removes records the
   step created, and a second rollback and a crashed rollback are safe.
5. Open after rollback refuses without `resumeAfterRollback`.
6. The rebind plan holds collisions and occupied targets, rejects non-string
   IDs, and rejects unknown fields in its output guard.

## Non-goals

Committing a rebind (applying `rebinds`), repo-local migration (G9.8), the
migration command (G12.3), public tools or CLI, rolling back more than one step.
