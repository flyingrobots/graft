# Invariant: Public API Uses a Finite, Documented Set of Import Paths

**Status:** Enforced
**Legend:** CORE

## What must remain true

The semver-public JavaScript module paths for Graft are a finite, documented
set, and these are all of them:

- `@flyingrobots/graft`
- `@flyingrobots/graft/browser` (the browser-safe single-buffer core, added
  for #545; it imports no Node built-ins and is listed in
  [Public API Contract](../public-api.md))

Adding a path needs an explicit decision, a `package.json` export, an entry in
the public API contract and a release-note line. (File name kept for stable
links; it began as the root-import-only rule.)

Deep imports into `src/**`, `dist/**`, or other implementation paths are
not public contract.

The documented export families in [Public API Contract](../public-api.md)
are the public package API. Those exports may evolve while Graft remains
pre-1.0, but release review must still classify changes to them as
externally meaningful.

## Why it matters

Without one explicit rule for which paths are public, the project drifts into a weak
posture:

- integrators guess which paths are safe to import
- internal file moves become accidental breaking changes
- release review misses real API breakage
- API posture falls behind CLI/MCP posture even though it is now a
  first-class surface

Keeping the set of public paths finite and documented keeps the public
contract reviewable.

## How to check

- `package.json` exposes the root import, `./browser` and `./package.json`,
  not a growing set of implementation subpaths
- `docs/public-api.md` defines the public export families and names deep
  imports as non-public
- README points at the public API contract
- release doctrine classifies public API changes explicitly
