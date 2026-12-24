---
title: "G6.7 durable-grant maintenance"
legend: SURFACE
cycle: SURFACE_g6-7-durable-grant-maintenance
---

# G6.7 durable-grant maintenance

Issue: flyingrobots/graft#152. Contract: "Tracking authorization" in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Durable-grant tracking may maintain history between sessions";
"Grant expiration or revocation pauses maintenance automatically").
Builds on G6.5 activation (registration), G6.6 (session-bound sibling) and
G6.8 (pause and resume).

## Hill

A history binding registered `durable-grant` is updated between sessions while
a host-issued grant is live. When the grant expires or is revoked, the binding
pauses automatically and its history stays frozen but readable. A paused
binding cannot resume without a live grant.

## Decisions

- Module `src/mcp/durable-grant-maintenance.ts`,
  `createDurableGrantMaintenance({ root, now, hooks? })` with `installGrant`,
  `revokeGrant`, `update`, `enforce` and `grant`.
- New record `workspaces/<ws>/maintenance-grants/<hb>.json`, one per binding
  (strict: `schemaVersion`, `workspaceId`, `historyBindingId`, `grantId`,
  `state` `active | revoked`, `expiresAt`, `revocationEpoch`, `sequence`;
  unknown fields quarantine, identity fields must equal the key). The grant ID
  is an opaque host ID (`[a-z][a-z0-9_]{2,127}`); no bearer token is stored.
- `installGrant` is host-issued: it needs a `durable-grant` registration (fail
  closed on a quarantined or missing one, refuse `session-bound`) and an
  existing, non-quarantined binding (it may be paused: a grant is installed
  before a lapsed binding resumes). `expiresAt` must be a future ISO time and
  `revocationEpoch` a non-negative safe integer. By compare-and-set an install
  replaces the record only when its epoch is at least the recorded epoch, and
  when the record is revoked only when the epoch is strictly greater: a
  revoked epoch is never reactivated and a lower epoch never replaces a
  higher one (`STALE_EPOCH`).
- `revokeGrant({ grantId, revocationEpoch })` records `revoked` at an epoch at
  least the recorded one and then pauses the binding. A revoke naming another
  grant ID is refused. A revoke that is interrupted before the pause is still
  honored: `update` and `enforce` see `revoked`.
- `update` re-reads exclusion, registration and grant, refuses a missing,
  mismatched, revoked or expired grant, and otherwise advances the grant
  record's `sequence` by compare-and-set and only then writes the binding
  update. Expiry is checked at the read and again after the authorizing write
  lands; the clock reading after the write defines authorization.
- Automatic pause: when `update` or `enforce` finds the grant revoked or
  expired, it pauses the binding (reason `authority-expired`) and `update`
  then refuses (`GRANT_REVOKED` or `GRANT_EXPIRED`). The pause is bound to the
  observed grant version: the grant record is first advanced by
  compare-and-set at the observed generation, so a renewal that landed since
  the read fails the CAS and the pause is not applied to a newer grant.
  Pausing is the only state change; nothing is deleted.
- Grant lock: `installGrant`, `revokeGrant`, the automatic pause and a G6.8
  `resume` of a `durable-grant` binding hold one per-binding lock
  (`workspaces/<ws>/maintenance-grant-locks/<hb>.json`, the record store's
  owner-token lock) from the grant write or check through the pause it implies.
  A renewal therefore lands wholly before the pause, whose compare-and-set then
  fails, or wholly after it. A renewal that lands after it does not reactivate
  the binding; that still takes a resume. An authorizing `update` does not take
  the lock; its compare-and-set orders it, and a revocation that completes before
  the history write lands refuses that write, because the binding is paused.
  `installGrant` also holds the workspace posture lock around its checks and write,
  so an install and a forget (G8.3) exclude each other. Lock order: posture lock,
  grant lock, then record locks. The lock has the record store's limits: a holder stalled past 30 s can
  be taken over, and a waiter gives up after 10 s with an error and no change.
- `enforce(key)` is the maintenance tick a runner calls; it returns a fresh
  `{ outcome: "live" | "paused" | "no-grant" | "inapplicable" }` projection.
  `no-grant` leaves the binding active on purpose: a binding is activated before
  its first grant can be installed, and until then every `update` is refused
  (`NO_GRANT`), so nothing maintains it. A forgotten binding that is tracked again
  is different: its revoked record is still there, so the first `enforce` or
  `update` pauses it. It needs a grant at a newer epoch and then a resume.
- `grant(key)` is read-only: it reads with `quarantine: false`, never
  mutates, and returns a fresh named-field projection
  (`none`, `quarantined`, or `active | revoked | expired` with `grantId`,
  `expiresAt`, `revocationEpoch`).
- G6.8 `resume` of a `durable-grant` binding additionally requires a live
  active grant for it; without one resume is refused, so an automatic pause
  cannot be undone without fresh authority. The grant is checked again after the
  binding is written: if it lapsed, or the check itself fails, the binding is
  paused again before the resume is refused. Recovery of a resume that crashed after
  that write makes the same checks under the grant lock: a lapsed grant, or a
  registration that is absent, quarantined or another binding's, pauses the binding
  and aborts the operation; a record that cannot be read pauses it and quarantines.
  While the lock is busy the operation stays `pending`. After a quick restart that is
  the dead process's lock, which goes stale after 30 s, and nothing schedules another
  pass: the host must call `reconcile` again. Until then the binding can still read
  as active, but no `update` gets past a lapsed grant and `enforce` pauses it once
  the lock is free.
- Forget (G8.3) never deletes a grant record. It refuses to plan or commit history
  while any grant of the workspace is not revoked, expired ones included, and keeps
  the revoked record as an epoch floor: tracking the same binding ID again needs an
  install at a newer epoch.
- The record model, its path and the grant lock live in
  `src/mcp/durable-grant-record.ts`, which activation, resume and forget share.
- The update payload and install inputs are copied as plain data (null
  prototype, own properties only), validated once, and only the copy is used.
  An optional history field given as `undefined` is the same as an omitted one;
  an unknown key is refused whatever its value.
- The `hooks`, `lockWaitMs` and G6.8 `seams.beforeGrantPause` are test seams.

## Acceptance criteria

1. A live grant allows updates across restarts, with no session.
2. No grant, wrong grant ID, revoked, expired, or `session-bound`
   registration: update refused, binding unchanged.
3. Expiry or revocation pauses the binding automatically; frozen history stays
   queryable.
4. A renewal racing an automatic pause (seam) is not paused by the stale
   observation, and none lands between a recorded lapse or revocation and its
   pause (seams); a revoke racing an update (seam) refuses the update.
5. A stale or lower revocation epoch cannot replace or reactivate a grant.
6. Quarantined or foreign-keyed grant records fail closed; `grant()` does not
   quarantine or write.
7. Resume of a durable-grant binding needs a live grant. A resume that finishes, or
   whose recovery settles it, does not leave the binding active when the grant lapsed
   or could not be read. Between a crash and that recovery it can, with updates refused.
8. A forget of history refuses while a grant is not revoked, and an install cannot
   land between forget's check and its last deletion.

## Non-goals

A background runner, public tools, matching the grant ID to the track plan's
`grantId` precondition (not recorded in the registration), purge of grant
records.
