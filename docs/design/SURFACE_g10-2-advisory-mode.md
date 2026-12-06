# G10.2 - Advisory mode

Issue: flyingrobots/graft#181. Builds on the G10.1 policy-decision API
(`src/policy/decision.ts`). Contract: "Hook Behavior" of
`SURFACE_graft-managed-workspace-store.md` ("reminders are contextual and
rate-limited ... not injected after every harmless native read").

## Hill

G10.1's `advisory` guidance says `remind` on every outline or refusal. G10.2
adds a durable throttle so a session is reminded once per reason, up to a small
cap, and never blocked. The throttle is a separate step from `decideRead`, so
`decideRead` stays pure.

`throttleGuidance({ decision, sessionId })` takes a validated `ReadDecision`
and returns a `ThrottledGuidance`: `action` (`remind` or `none`) and a
`throttle` code that says why.

## Decisions

- Throttle key: (session ID, governance reason code). The first eligible
  decision for a pair reminds; later ones are suppressed (`ALREADY_REMINDED`).
- Cap: a session gets at most `maxPerSession` reminders (default 5), then
  `SESSION_CAP`.
- State: one record per session under the managed record store,
  `advisory/<sha256(sessionId)>.json`, holding `{ sessionId, reminded, total }`.
  It survives restart. Concurrent callers serialize on the store's generation
  check, so exactly one caller wins a reminder slot.
- The record's `sessionId` must equal the session being asked about; a
  mismatching or malformed record is quarantined by the store.
- Losing the record would re-enable reminders and weaken the rate limit, so the
  read fails closed on quarantine: the result is `none` / `STATE_QUARANTINED`.
- Any other state failure (I/O error, retry budget exhausted) fails open for
  blocking and suppresses the reminder: `none` / `STATE_UNAVAILABLE`. Advisory
  mode never blocks, so no throttle outcome sets `blockedBy`.
- Ineligible decisions (guidance `off` or `none`, authorization denied) never
  touch the store (`NOT_ELIGIBLE`).
- Inputs: `sessionId` must be a string; a decision must pass
  `ReadDecisionSchema` with own properties. Output shape is a strict schema
  that rejects unknown and inherited fields.

## Acceptance criteria

- First eligible outline or refusal for a session reminds; the repeat does not.
- A different reason, or a different session, reminds independently.
- After the cap, no further reminders.
- Restart (a new throttle over the same root) remembers prior reminders.
- Concurrent identical decisions produce exactly one reminder.
- A quarantined state record suppresses reminders and is not recreated.
- No outcome blocks; `off` and authorization denial touch no state.
- Non-string session IDs and malformed decisions are rejected.

## Non-goals

Wiring the existing hooks to the throttle, `balanced` and stricter modes
(G10.3 to G10.5), daemon cross-workspace classification (G10.6), outage
configuration (G10.7), time-based windows.
