# G10.4 - Strict mode

Issue: flyingrobots/graft#183. Builds on G10.1 (`src/policy/decision.ts`),
G10.2 (`src/cache/advisory-throttle.ts`) and G10.3 (balanced mode). Contract:
"Hook Behavior" of `SURFACE_graft-managed-workspace-store.md` (`strict` forces
most source reads through Graft unless clearly small or allowlisted).

## Hill

Add the `strict` guidance mode. Strict blocks every native read that governance
would not refuse, except a read that is clearly small or that an explicit
allowlist names. It stays a decision for instrumented clients, never an OS
sandbox.

## Decisions

- `GUIDANCE_MODES` gains `strict`.
- `guideRead("strict", governance, exemptions)`:
  - `outline` projection: `block` (as balanced).
  - `refused` projection: `remind` (governance keeps the block).
  - `content` projection: `none` when the read is exempt, otherwise `block`.
- A read is exempt when it is clearly small (`lines <= smallFile.lines` and
  `bytes <= smallFile.bytes`, both inclusive) or its workspace-relative path
  matches the allowlist. Defaults: 50 lines and 2048 bytes.
- Allowlist entries are workspace-relative and explicit: `.ext` matches a file
  extension on the final segment, `dir/` matches everything beneath that
  directory, anything else is an exact relative path. No globs. An entry that
  is empty, absolute, contains `..`, `.` or empty segments, contains a
  backslash or NUL, is not a string, or whose `dir/` or exact form is not
  normalized makes the whole decision throw, so a typo never widens policy
  silently. `smallFile` thresholds must be non-negative safe integers and
  not exceed the static governance thresholds.
- Both options cross a trust boundary: `decideRead` copies them into plain
  frozen data once, validates the copy, and never re-reads the caller's object.
- Exemptions only matter in `strict`. Other modes validate them and ignore them.
- An `.ext` entry needs a basename longer than the extension, so `a/.md` is not a `.md` file.
- `blockedBy` is unchanged: `guidance` when guidance blocks and governance did
  not refuse. The decision schema now accepts a block in `balanced` or `strict`.
- Throttle: a strict block is a policy outcome like a balanced block: never
  throttled, never touches the store, `block` / `BLOCKING`. The defense-in-depth
  rule accepts `balanced` and `strict` as blocking modes.
- Hook-lockdown (G10.5) is not claimed here.

## Acceptance criteria

- Strict blocks a content read that is large enough and not allowlisted.
- Strict allows a clearly small read, at the exact boundary, and blocks one
  line or byte above it.
- Strict allows an allowlisted extension, directory and exact path, and does
  not allow a sibling prefix (`docs/` does not match `docs-evil/x`).
- Strict still blocks an outline and still defers a refusal to governance.
- Authorization and governance stay ahead of guidance.
- Invalid allowlist or threshold input is rejected; caller mutation after the
  call cannot change a returned decision.
- Balanced, advisory and off decisions are unchanged by exemptions.
- A repeated strict block is blocked again, writes no state, and survives a
  quarantined or failing store; advisory and off never block.

## Non-goals

Hook wiring, `hook-lockdown` (G10.5), cross-workspace classification (G10.6),
outage configuration (G10.7), user-facing configuration of the allowlist.
