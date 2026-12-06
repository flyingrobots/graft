# G10.1 - Shared policy-decision API

Issue: flyingrobots/graft#180. Contract: "Hook Behavior" and principle 11 of
`SURFACE_graft-managed-workspace-store.md`; roadmap row G10.1.

## Hill

One pure function, `decideRead`, answers a read question in three separate
layers. Each layer has its own result type, its own reason codes, and its own
authority:

1. **Authorization safety** (`authorizeRead`). Is the path inside a root the
   caller is authorized for? Non-negotiable. A path outside every authorized
   root is classified and denied, never skipped. Nothing below can override it.
2. **Content governance** (`governRead`). The existing `evaluatePolicy`
   (bans, `.graftignore`, size and budget caps), unchanged. Runs only after
   authorization allows, so a denied path leaks no size or content facts.
3. **Hook guidance** (`guideRead`). Client-facing nudges. Modes in this slice:
   `off` and `advisory`. Guidance never blocks and never changes the other
   layers' outcomes.

The composed `ReadDecision` names which layer blocked (`blockedBy`), if any.

## Acceptance criteria

- Authorization denies a path outside all roots, including `..` traversal and
  sibling-prefix names (`/a/repo-evil` is not under `/a/repo`).
- A path under an extra authorized root outside cwd is allowed and classified
  with the root that matched.
- Governance is not evaluated when authorization denies.
- Guidance in `off` and `advisory` cannot produce a block, whatever the
  governance result; advisory reminds only when governance projected an
  outline or refusal.
- `blockedBy` is `authorization`, `governance`, or `null`; never `guidance`.
- Results are frozen, validated by strict schemas that reject unknown fields,
  and calls share no mutable state (concurrent calls agree).

## Non-goals

`balanced`, `strict`, `hook-lockdown` (G10.3 to G10.5), rate limiting (G10.2),
daemon-side cross-workspace classification (G10.6), outage behavior (G10.7).
The existing hooks are not rewired in this slice. The API is pure, so there is
no persisted state and no restart behavior to test.
