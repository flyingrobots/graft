# G10.7 - Outage behavior

Issue: flyingrobots/graft#186. Builds on G10.1 (`src/policy/decision.ts`),
G10.2 and G10.3 (`src/cache/advisory-throttle.ts`). Contract: "Failure
behavior" and "Hook Behavior" of `SURFACE_graft-managed-workspace-store.md`
("advisory and balanced hooks generally fail open with a warning; strict and
hook-lockdown must be configurable as fail-open or fail-closed").

## Hill

When the daemon or the classifier a hook depends on is unavailable, a hook
needs one answer: allow the native read or block it, and whether to warn. G10.7
adds a pure resolver for that answer and a durable notice throttle so an
outage cannot produce a warning on every read.

## Decisions

- `OUTAGE_KINDS`: `daemon-unavailable`, `protocol-incompatible`,
  `classification-failed`.
- `resolveOutage({ mode, kind, config })` returns a frozen named-field
  `OutageDecision`: `layer`, `mode`, `kind`, `behavior` (`fail-open` or
  `fail-closed`), `action` (`allow` or `block`), `osEnforced` (always `false`).
- `off`, `advisory` and `balanced` always fail open. They are not
  configurable: a config naming them is rejected.
- `strict` and `hook-lockdown` read `config`, a strict object with optional
  `strict` and `hook-lockdown` entries of `fail-open` or `fail-closed`. The
  default is `fail-open`, so a missing or unreadable daemon never locks a
  person out unless they asked for it. `strict` and `hook-lockdown` are not
  yet `GuidanceMode` values (G10.4, G10.5); the resolver accepts them so those
  slices only add the mode.
- Config is deep-copied as plain data and validated once. Unknown, inherited
  and non-enum fields are rejected.
- `osEnforced` is a literal `false`: fail-closed means the instrumented client
  hook blocks, never an OS sandbox.
- Notice throttle (`createOutageNotice`): a fail-open outage warns once per
  (session, kind). A fail-closed block is policy: it always notifies, never
  touches the store, and cannot be suppressed by state failure.
- State: one record per session, `outage/<sha256(sessionId)>.json`, holding
  `{ sessionId, noticed }`. It survives restart. The record must match its
  session. Losing it would re-enable warnings, so the read fails closed on
  quarantine (`STATE_QUARANTINED`, no warning). Other state failures suppress
  the warning (`STATE_UNAVAILABLE`). Neither changes `action`.
- Concurrent callers serialize on the store's generation check, so exactly one
  caller wins the warning for a kind.
- Output (`OutageNoticeSchema`) is a fresh projection with a strict schema.

## Acceptance criteria

- off, advisory and balanced fail open for every kind; config cannot change it.
- strict and hook-lockdown follow config; default is fail-open.
- Fail-closed blocks for every kind and reports `osEnforced: false`.
- Unknown, inherited and invalid config fields are rejected.
- First fail-open outage per (session, kind) warns; repeat does not; another
  kind or session warns independently.
- Restart remembers; concurrent identical outages warn exactly once.
- Quarantined state suppresses the warning and is not recreated.
- Fail-closed never touches state and survives a failing store.

## Non-goals

Hook wiring, `strict` and `hook-lockdown` modes (G10.4, G10.5), cross-workspace
classification (G10.6), time-based windows, outage detection.
