---
title: "B1' T13a: admit read-only sessions without strands"
kind: design-packet
status: active
legend: CORE
source_issue: flyingrobots/graft#388
parent: docs/design/CORE_b1-echo-host.md
---

# B1' T13a: admit read-only sessions without strands

Source issue: [flyingrobots/graft#388](https://github.com/flyingrobots/graft/issues/388)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md), task T13a (Table 8, Figure 2), section Ownership; ADR 0001 section 5 and D12
Builds on: [T12](CORE_b1-t12-indexer-role.md), the admission boundary this extends.

## Hill

A read-only session is admitted without allocating a strand, and every divergent-context allocation is refused `unsupported` on this pin, the 65th included, because the host never reaches the pin's fork-capacity refusal.

## Acceptance criteria

- A read-only session allocates no strand, shown by a test.
- A divergent-context allocation is refused `unsupported`, shown by a test, including a 65th one.

## Decisions

1. Admission is supervisor-local. `HostSupervisor.admitSession(target, request)` decides in the daemon and sends nothing to the host, so no strand can be created on any path: the host protocol has no strand-allocating kind, and the T12 session allowlist (`hello`, `status`) is unchanged.
2. Request shape. The request is deep-copied once as plain data (the T12 snapshot). `{ mode: "read-only" }` with no other own field is admitted. A `divergent` mode is refused `unsupported` whatever else it carries, with no count and no inspection of further fields. Anything else (non-plain data, a missing or non-string `mode`, an unknown mode, an extra field on a read-only request) is refused `malformed`. An inherited `mode` is never read.
3. Output. An admission is a fresh named projection `{ outcome: "admitted", sessionId, mode: "read-only", repositoryId }`; a refusal is a fresh frame in the host's refused shape with code `unsupported` or `malformed`. Nothing of the request is echoed.
4. No hidden state. Admission keeps no strand, fork or per-session record. `sessionId` is a fresh random UUID; session lifecycle is a later concern.
5. No count limit. The refusal does not depend on how many contexts were requested, so the 65th is refused exactly as the first. Mapping a capacity refusal to `exhausted` is T13b.
6. Rejected: eager forks, which the pin refuses at the 65th with an unrelated message.
7. The running-host check happens at admission, so admission refuses with `HostNotRunningError` when no host runs, as both T12 paths do.

## Playback questions

- Does a read-only session cause host traffic? No: the host receives only its handshake.
- What does the 65th divergent request receive? `unsupported`, as the first did.

## Non-goals

Lazy strand allocation (T13b), session lifecycle and wiring into daemon start (flyingrobots/graft#452), endpoint restriction (T11b).
