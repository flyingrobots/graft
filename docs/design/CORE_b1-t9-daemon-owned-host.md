---
title: "B1' T9: one daemon-owned host per repository"
kind: design-packet
status: active
legend: CORE
source_issue: flyingrobots/graft#384
parent: docs/design/CORE_b1-echo-host.md
---

# B1' T9: one daemon-owned host per repository

Source issue: [flyingrobots/graft#384](https://github.com/flyingrobots/graft/issues/384)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md), task T9 (Table 8), section Ownership

## Hill

`HostSupervisor`, the class the daemon will hold, runs exactly one native host process per registered repository, routes each request to the host of its registration, stops the hosts when it stops, and a second daemon on the same repository refuses instead of starting a second host. Wiring the supervisor into daemon start and stop is not part of this task (a follow-up task, to be filed); this task proves the contract through the class API. No structural operation uses the hosts yet.

## Acceptance criteria

- Two daemons on one repository never yield two hosts (concurrent starts, symlinked path, restart after daemon death).
- A request goes to the host of its registration and to no other.
- Stopping the daemon stops its hosts; a daemon killed without cleanup leaves no live host.

## Decisions

1. Supervision. `HostSupervisor` (`src/daemon/host-supervisor.ts`) spawns one `graft-echo-host` child per registration with piped stdio. Per-client hosts are rejected (parent packet).
2. Identity of a registration comes from the T8 registry (`RepositoryRegistry`), so an alias, a subdirectory or a linked worktree reaches the same host.
3. Orphan safety. The host exits when its stdin closes, so a daemon that dies by SIGKILL closes the pipe and the host ends. The supervisor never relies on cleanup code running.
4. Cross-daemon ownership. Per namespace the supervisor keeps an owner record `hosts/<namespace>.owner` (daemon id, daemon pid, host pid) written under the shared owner-token lock. A start finds the record; if it names another daemon whose pid, or whose host pid, is alive, the start refuses with `HostOwnedError` carrying the owner's pids. The first slice is refuse, not rendezvous: there is no daemon endpoint to rendezvous through until later tasks. A dead owner's record is replaced; a lock is never deleted to take ownership. A malformed record fails closed (`HostOwnerCorruptError`).
5. Routing. The supervisor assigns request ids per host and matches responses by id. A host that exits fails its pending requests with a typed error and is dropped; it is not restarted silently.
6. Identity. A host is accepted only if its `hello` reports the expected protocol, binary, Echo pin and package (`expectedIdentity`, required); any difference kills the child and refuses with `HostIdentityMismatchError` (`protocol-mismatch`), per threat model E6 and M5.
7. Stop. Close stdin, wait for exit, then SIGKILL after a grace period; the owner record is removed only if it is still ours.

Stdout lines are capped at 4 MiB without a newline, and a child `error` after spawn is absorbed so it settles through exit.

## Playback questions

- Which daemon owns the host when two terminals start on one repository through a symlink? The first to take the claim; the other gets `HostOwnedError`.
- Can a dead daemon strand the repository? No: its host ends with stdin and its record is replaced.

## Non-goals

WAL lease exclusivity proof, pid-reuse hardening and upgrade handover (T10), endpoint restriction (T11b), rendezvous over an endpoint, using the host for any operation.
