---
title: "B1' T12: enforce the indexer role at host admission"
kind: design-packet
status: active
legend: CORE
source_issue: flyingrobots/graft#387
parent: docs/design/CORE_b1-echo-host.md
---

# B1' T12: enforce the indexer role at host admission

Source issue: [flyingrobots/graft#387](https://github.com/flyingrobots/graft/issues/387)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md), task T12 (Table 8), section Ownership; ADR 0001 section 4

## Hill

Only the daemon's committed-history indexer path can mutate the base worldline. A role is a property of the connection origin, never of a request: a client that claims the indexer role is refused `unauthorized`, and the daemon indexer path still mutates successfully.

## Acceptance criteria

- A client claiming the indexer role is refused `unauthorized`, shown by the authorization group.
- The daemon indexer path mutates successfully, shown by a test.

## Decisions

1. Role from origin. The native host already grants base-worldline mutation only to a connection it was launched as the indexer (`--indexer`, T3/T6); the request schema has no role field and rejects one as `malformed`. `HostSupervisor` is the only launcher, always passes `--indexer` itself, and so owns the one indexer connection per repository. A caller-supplied `hostArgs` cannot remove it.
2. Two paths on one connection. One host serves one connection (T9), so the supervisor splits origins in front of it. `request()` is the session path: it forwards only `hello` and `status`, and answers every other kind, including `submit`, with a locally built `refused` frame carrying `unauthorized`, without reaching the host. `indexerRequest()` is the daemon indexer path and is the only way a `submit` reaches the host. The session path is an allowlist, so a new kind is refused until it is added deliberately; session strands are T13a.
3. Rejected: a role field in requests (a client controls it); a role string in the occurrence.
4. Strictness. The session path accepts only a plain object with own `kind`; an inherited or non-string `kind` is refused `unauthorized`. A request carrying `requestId` has it overwritten by the supervisor.
5. Residual risk. The host trusts its launching parent. Another local process connecting to the host is outside this task and is covered by the T11b endpoint restriction.

## Playback questions

- Can a session submit to the base worldline by any request shape? No: the session path forwards only `hello` and `status`.
- Does a restarted host keep the roles? Yes: each start passes `--indexer`.

## Non-goals

Session strand admission (T13a), endpoint restriction (T11b), wiring the supervisor into daemon start (flyingrobots/graft#452).
