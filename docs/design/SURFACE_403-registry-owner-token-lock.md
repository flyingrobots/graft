---
title: "Registry lock on the owner-token lock"
legend: SURFACE
cycle: SURFACE_403-registry-owner-token-lock
---

# Registry lock on the owner-token lock

Issue: flyingrobots/graft#403. Builds on the shared lock from #413
(`src/mcp/owner-token-lock.ts`).

## Hill

The repository registry admits exactly one writer, including while a stale lock
is being taken over. A contender never vacates the lock path of a live lock.

## Decisions

- `breakStaleLock` (rename aside, link back) is deleted. `withLock` uses
  `createOwnerTokenLock`: acquire is `link`, stale takeover is a claimed
  `rename` over the stale token, release unlinks only if the token is ours.
- The shared lock is asynchronous, so `RepositoryRegistry.register` returns
  `Promise<RegistryEntry>`. `lookup` and `list` stay synchronous (they take no
  lock). The registry has no production caller yet, so no caller migrates.
- The PID-in-file lock content and dead-holder detection (`holderIsDead`) go
  away: tokens are random, so only age (60 s) marks a lock stale. A crashed
  holder therefore delays a takeover by up to the stale bound.
- The lock file keeps its name, `repository-registry.lock`. Registry data
  format is unchanged.

## Acceptance

- A deterministic test with injected steps (`beforeClaim`, `afterClaim`) shows
  a third waiter cannot take the lock while a live lock is mid-takeover, and
  that lock path is never empty during takeover.

## Non-goals

Registry data format; changing the shared lock.
