---
title: "B1': Graft Echo host threat model"
kind: design-packet
status: draft
legend: CORE
source_issue: flyingrobots/graft#379
governing_decision: docs/adr/0001-structural-history-on-echo.md
---

# B1': Graft Echo host threat model

Source issue: [flyingrobots/graft#379](https://github.com/flyingrobots/graft/issues/379) (task T11a)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md)
Governing decision: [ADR 0001](../adr/0001-structural-history-on-echo.md), sections 4, 6 and 8

This document lists the threats to the native Echo host and the control each surface needs. It describes controls; it does not implement them. Task T11b enforces them.

## Assumption: no sandbox against the same user

The host is a process that runs as the operating-system user who runs the Graft daemon. The process boundary is **not** a sandbox against that user. Any process running as the same user can read the host's memory, signal it, replace its binary, read and write the WAL directory and attach a debugger. The host therefore does not defend against a hostile same-user process, and no control below claims to.

The controls instead cover three narrower things:

1. Other users on the machine cannot reach the host.
2. A well-behaved but confused or buggy same-user client cannot ask the host to do something outside the protocol, such as naming a WAL path.
3. The host's own output does not leak confidential repository content into logs.

Anything beyond this, such as a malicious same-user process, is out of scope and is stated as residual risk in Table 6.

## Assets and actors

| Asset | Why it matters |
| --- | --- |
| The WAL and its namespace | It is the repository's only structural history ([ADR section 4](../adr/0001-structural-history-on-echo.md#4-ownership-and-identity)) |
| The base worldline | Only the committed-history indexer may mutate it |
| The installed law package | The host runs only the Wesley-generated package |
| Repository content seen during observation | Subject to the confidentiality rules of [ADR section 6](../adr/0001-structural-history-on-echo.md#6-structural-observation-law) |

| Actor | Trust |
| --- | --- |
| Graft daemon | Trusted; owns the registry and starts the host |
| Client session (agent or tool) | Authenticated as a session only; holds no indexer authority unless the daemon grants it |
| Another OS user | Untrusted |
| Another process of the same OS user | Not defended against (see above) |

_Table 1. Assets and actors._

## Surfaces

The host exposes three surfaces: the endpoint, the request contents and the diagnostics. STRIDE letters in Tables 2 to 4 are Spoofing, Tampering, Repudiation, Information disclosure, Denial of service and Elevation of privilege.

### Endpoint

The protocol runs over the host's stdin and stdout, a pipe the daemon owns. The only other reachable endpoint is the daemon's rendezvous endpoint, through which a second daemon finds the existing owner ([packet, Ownership](CORE_b1-echo-host.md#ownership)).

| Id | STRIDE | Threat | Control |
| --- | --- | --- | --- |
| E1 | S, E | Another OS user connects to the rendezvous endpoint and speaks the protocol | The endpoint lives under a per-user directory with mode 0700 and the socket with mode 0600; the host verifies the peer's user id and refuses any other with `unauthorized` |
| E2 | S | A stale or squatted endpoint path points at a hostile listener | The client checks that the path is owned by the current user and is a socket, never follows a symlink into it, and refuses otherwise |
| E3 | E | The endpoint listens on a network interface | The host never binds a network address; only a filesystem-local endpoint or an inherited pipe is allowed |
| E4 | D | A client floods requests or holds connections open | Finite limits declared in `hello` (frames, requests in flight, queued responses, response bytes); breach gives typed `exhausted`, never silent dropping |
| E5 | T | A second host takes the WAL lease through a different alias or after a crash | One WAL owner per namespace; a lock is never deleted to take ownership; unproven storage is refused ([packet, Ownership](CORE_b1-echo-host.md#ownership)) |
| E6 | S | A different binary, Echo pin or package answers `hello` | The client refuses any mismatch with `protocol-mismatch`; there is no fallback |

_Table 2. Endpoint threats and controls._

### Request contents

| Id | STRIDE | Threat | Control |
| --- | --- | --- | --- |
| R1 | T, E | A request carries a WAL path, so the host opens or writes an attacker-chosen file | The decoder has no field for a WAL path; unknown fields are refused as `malformed`. The host derives the path from the registration only |
| R2 | E | A request carries package bytes, so the host installs unreviewed law | The host installs only the package compiled in at build; no field carries package bytes, and the build check proves the generated directory matches regeneration |
| R3 | E | A request carries an executable path, so the host runs attacker-chosen code | No field carries an executable path; the host never spawns a process named by a request |
| R4 | E | A client claims the indexer role to mutate the base worldline | The role is decided by the daemon at session creation and never read from a request body; a non-indexer mutation is refused `unauthorized` |
| R5 | T | A malformed or oversized frame corrupts parsing state | Strict one-line decoding under a byte limit; an oversized line is discarded while read and refused `frame-too-large`; integers beyond 2^53 - 1 are decimal strings |
| R6 | T, R | An occurrence identity is reused with different content, or replayed to repeat an effect | Reuse with a different binding is refused `occurrence-conflict`; a retry asks for the status of the same occurrence, so a replay costs a query, never a second effect |
| R7 | D | A request names a path or repository that is a symlink, alias or linked worktree to dodge the registry | The registry canonicalizes paths and treats aliases and linked worktrees as one registration; independent clones are separate registrations |
| R8 | I | A request reads another registration's history | Every request binds to one registration; the host refuses a request whose registration the session was not admitted to |

_Table 3. Request-content threats and controls. R1 to R3 are what T11b must test directly._

### Diagnostics

| Id | STRIDE | Threat | Control |
| --- | --- | --- | --- |
| D1 | I | Stderr or logs include file content, excluded paths or secrets | Diagnostics carry identities and codes, never repository content or excluded paths; confidential-file rules apply before data reaches any log ([ADR section 6](../adr/0001-structural-history-on-echo.md#6-structural-observation-law)) |
| D2 | I | A refusal or `rejected` outcome echoes the offending input back, leaking its content | Refusals carry a code and a named field or resource, not the raw input; the runtime obstruction attached to `rejected` is checked against the same rule |
| D3 | T | Diagnostic text is written to stdout and corrupts a frame | Stdout carries only protocol frames; all diagnostics go to stderr |
| D4 | I | Log files are readable by other users | Log files are created with mode 0600 inside the per-user directory |
| D5 | I | A crash dump or panic message includes request data | Panics are caught at the frame boundary and reported as a code; core dumps are not relied on, and this is residual risk against the same user |
| D6 | R | An operation leaves no trace, so a dispute about what ran cannot be settled | The durable occurrence record in the WAL is the audit trail; logs are not the record of truth |

_Table 4. Diagnostic threats and controls._

## Controls that T11b must enforce

Table 5 lists what T11b implements and the evidence each needs. The first two rows are the T11b outcome stated in [Table 8 of the packet](CORE_b1-echo-host.md#proposed-task-split).

| Control | Threats | Evidence |
| --- | --- | --- |
| The endpoint is restricted to the owning user | E1, E2, E3 | A second OS user, or a wrong-mode path, is refused |
| Requests with WAL paths, package bytes or executable paths are refused | R1, R2, R3 | Each field, sent to the real host, gets a typed refusal and no effect |
| Indexer role is never taken from a request | R4 | The conformance Authorization group |
| Diagnostics hold no excluded content | D1, D2, D4 | The conformance Diagnostics group |

_Table 5. Enforcement handoff to T11b._

## Residual risk

| Risk | Why it stays | Mitigation outside the host |
| --- | --- | --- |
| A hostile same-user process reads or writes the WAL, signals the host or swaps the binary | The process boundary is no sandbox against the same user | Run Graft under a user that holds no untrusted code; treat the repository history as that user's data |
| A compromised daemon grants the indexer role | The daemon is the trusted root | Distribute only reviewed releases ([ADR section 10](../adr/0001-structural-history-on-echo.md#10-distribution-and-compatibility)) |
| A core dump or swap exposes memory | Same-user read access | Operator disk and swap protection |
| Multi-host shared storage | Exclusivity cannot be proven | Refused; not a supported configuration |

_Table 6. Risks the host does not remove._

## Review checklist for new surfaces

A change that adds a request field, an endpoint or a diagnostic must add a row to Tables 2 to 4 in the same pull request. A request field that names a path, bytes or an executable is a protocol version change and needs a new review of this document.
