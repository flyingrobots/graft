---
title: "G6.6 session-bound maintenance"
legend: SURFACE
cycle: SURFACE_g6-6-session-bound-maintenance
---

# G6.6 session-bound maintenance

Issue: flyingrobots/graft#151. Contract: "Tracking authorization" in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Session-bound tracking updates history only during authorized sessions").
Builds on G6.5 activation (maintenance registration) and G6.1 bindings.

## Hill

A history binding registered `session-bound` is updated only while one
authorized session holds it. Without an open, unexpired session for that
binding, an update is refused and history stays frozen but readable.

## Decisions

- Module `src/mcp/session-maintenance.ts`, `createSessionMaintenance({ root, now, hooks? })`
  with `openSession`, `closeSession`, `update` and `session`.
- New record `workspaces/<ws>/maintenance-sessions/<hb>.json`, one per binding
  (strict: `schemaVersion`, `workspaceId`, `historyBindingId`, `sessionId`,
  `state` `open | closed`, `authorizedAt`, `expiresAt`, `sequence`; unknown
  fields quarantine). Identity fields must equal the key. Reads fail closed on
  quarantine: losing the record never reads as "no session" and never as
  permission.
- Session IDs are caller-supplied free IDs (`[a-z][a-z0-9_]{2,127}`); a
  non-string or malformed ID is refused.
- `openSession` needs a `session-bound` registration (fail closed on a
  quarantined or missing one, refuse `durable-grant`) and an active, readable,
  unfrozen binding. One session holds a binding: a different live session is
  refused (`SESSION_HELD`); the same ID renews; a closed or expired record is
  replaced by compare-and-set.
- `update` re-reads registration and session, refuses on missing, closed,
  mismatched or expired session, then advances the session record's
  `sequence` by compare-and-set and only then writes the binding update. A
  `closeSession` that lands first makes the CAS fail, and the retry sees
  `closed`, so a closed session is never used. An update authorized before a
  close may land after it; authorization is decided at the CAS.
- A session ending does not pause the binding (lifecycle belongs to G6.8);
  it makes the registration inert for updates. Binding expiry, pause and
  consent revocation still refuse updates in the binding service.
- The update payload is validated before the authorizing session write, so a
  malformed payload is refused without advancing the session record.
- The expiry window: a session is live while `expiresAt` is later than now;
  at `expiresAt` it counts as expired. `expiresAt` must be a future ISO time
  at open, and a renewal sets a new `expiresAt`. Expiry is checked at the
  authorizing read and again after the authorizing write lands; the clock
  reading after the write defines authorization, so an update whose session
  expired before the write landed is refused. The only remaining window is
  the binding write that follows that final check, and the binding's own
  authority expiry still applies.
- Before the authorizing write, the binding must be active and its consent
  authority must verify for the binding's scope; an interrupted revocation
  (authority revoked, binding not yet paused) refuses with `CONSENT_REVOKED`.
- The payload is copied as plain data and validated once; only the copy
  reaches the binding service.
- `hooks.afterSessionRead` is a test seam between the read and the CAS.

## Acceptance criteria

1. An update with an open session succeeds and survives a restart.
2. No session, closed, expired, wrong-ID, or `durable-grant` registration:
   update refused, binding unchanged.
3. A close racing an update (seam) refuses the update; two openers of one
   binding yield exactly one holder.
4. Quarantined or foreign-keyed session/registration records fail closed.
5. Frozen history stays queryable after the session ends.

## Non-goals

Durable-grant maintenance (G6.7), a background runner, public tools.
