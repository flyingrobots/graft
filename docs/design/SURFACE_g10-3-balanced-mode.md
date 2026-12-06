# G10.3 - Balanced mode

Issue: flyingrobots/graft#182. Builds on G10.1 (`src/policy/decision.ts`) and
G10.2 (`src/cache/advisory-throttle.ts`). Contract: "Hook Behavior" of
`SURFACE_graft-managed-workspace-store.md` (`balanced` blocks expensive native
reads that have safe Graft alternatives).

## Hill

Add the `balanced` guidance mode. When governance projects a read to an
`outline` (too many lines, session byte cap, or budget cap), the native read is
expensive and `safe_read` returns the outline, so guidance blocks it. Every
other read keeps the advisory behavior. The mode never claims OS-level
enforcement: it is a decision for instrumented clients.

## Decisions

- `GUIDANCE_MODES` gains `balanced`. `GuidanceDecision.action` gains `block`.
- `guideRead("balanced", governance)`:
  - `outline` projection: `block`. A safe alternative (`safe_read`) exists.
  - `refused` projection: `remind`. Governance already blocks it; guidance adds
    the nudge and does not take over the block.
  - `content` projection: `none`. A cheap read stays native.
- `blockedBy` gains `guidance`. It is `guidance` only when guidance blocks and
  governance did not refuse. Authorization and governance keep precedence, so
  `blockedBy` names the first layer that blocks, in that order.
- Advisory and `off` still never produce `block` or `blockedBy: guidance`.
- Throttle (`throttleGuidance`): a `block` is a policy outcome, not a reminder.
  It is never throttled, never capped, and never touches the store, so a
  repeated expensive read is blocked every time. It returns
  `block` / `BLOCKING`. Reminders under `balanced` (refusals) use the advisory
  throttle unchanged.
- Blocking does not depend on state, so a state failure cannot turn a block
  into an allow. Reminder suppression on `STATE_QUARANTINED` and
  `STATE_UNAVAILABLE` is unchanged.
- Schemas stay strict: unknown and inherited fields are rejected, and
  `block`, `balanced`, `guidance` and `BLOCKING` are accepted values.

## Acceptance criteria

- Balanced blocks an outline decision for each outline reason; the decision
  names `blockedBy: "guidance"`.
- Balanced does not block content, and does not change a governance refusal
  (`blockedBy: "governance"`).
- Authorization denial and governance refusal stay ahead of guidance.
- Advisory and `off` never block on the same input.
- A repeated blocking decision is blocked again and writes no state.
- Refusals under balanced still remind once per reason through the throttle.
- A block survives a quarantined or failing store.

## Non-goals

Hook wiring, `strict` and `hook-lockdown` (G10.4, G10.5), cross-workspace
classification (G10.6), outage configuration (G10.7).
