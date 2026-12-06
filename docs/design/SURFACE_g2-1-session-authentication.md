# G2.1 - Session authentication

Issue: flyingrobots/graft#111. Contract: `SURFACE_graft-managed-workspace-store.md`
("Authorization boundary"); roadmap: `SURFACE_graft-managed-workspace-store-roadmap.md` (G2).

## Hill

The daemon can mint a session grant, authenticate a presented credential against
it, and refuse expired, revoked or unknown credentials. The daemon socket is
verified restricted to the daemon's own user. Knowing a grant ID grants nothing.

## Decisions

- A grant has an opaque ID (`grant_` plus 128 random bits) and a separate secret
  credential (256 random bits). Only the credential's SHA-256 digest is kept.
  The grant ID is safe to put in receipts; it cannot authenticate.
- A grant carries allowed roots (absolute, normalized), an expiry, and a
  monotonic epoch. Revocation is permanent and bumps the epoch.
- `authenticate` returns a typed result: `ok` with the grant view, or a refusal
  reason (`unknown`, `expired`, `revoked`). Callers cannot distinguish a wrong
  credential from an unknown one.
- `authorizeRoot` allows a path only when it is equal to or inside an allowed
  root by path-segment containment, so `/work/server-evil` is not inside
  `/work/server`. Symlink-safe opening is G2.5's job, not this slice.
- Time comes from an injected clock, so expiry tests need no sleeping.
- Socket restriction: after listen, the daemon verifies the socket is owned by
  the current uid with no group or other permission bits, and refuses to start
  otherwise. Named pipes and win32 are skipped. The check uses `lstat`, so a
  symlink or any non-socket file is refused, and the parent directory must not
  be group- or world-writable.
- Credential comparison is by digest-keyed `Map` lookup, not `timingSafeEqual`.
  The credential has 256 random bits, so a timing signal reveals only
  digest-prefix information, which does not help recover the secret. This is
  the chosen design for "constant-time comparison".
- Deferred: the socket exists with umask-derived permissions between `listen`
  and the tighten-and-verify step. Closing that window (restrictive umask or a
  0700 parent directory at creation) and a daemon-server wiring test are not in
  this slice; the parent-directory check bounds the exposure meanwhile.
- Deferred: expired and revoked grants are not evicted from the registry.

## Acceptance criteria

- A valid credential authenticates; its grant ID alone does not.
- Expired and revoked grants are refused; revocation takes effect immediately.
- A path outside every allowed root, or in a sibling sharing a name prefix, is refused.
- Credentials are never stored or returned after issue.
- A world- or group-accessible socket fails the restriction check.

## Non-goals

Wiring grants into the MCP request path, receipts (G2.10), durable grants (G6.7),
workspace views (G2.8), and path-opening safety (G2.5).
