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
Written on 2026-12-05 against packet commit `5a61c9dc`; revised in response to the Baker Street review of that commit.

## Summary

This document lists the threats to the native Echo host and the control each surface needs. It describes controls; it does not implement them. Task T11b enforces them.

Every control below is **proposed**: no code or test provides it yet, and a reader must not take any row as current behaviour. Table 10 says what must be true before each control counts as implemented.

The document covers the endpoint, request contents, diagnostics, and managed state and lifecycle. Within them it names each STRIDE letter that applies and says why the others do not.

## Assumption: no sandbox against the same user

The host is a process that runs as the operating-system user who runs the Graft daemon. The process boundary is **not** a sandbox against that user, so the host does not defend against a hostile same-user process and no control below claims to.

Any process running as the same user can read the host's memory, signal it, replace its binary, read and write the WAL directory and attach a debugger. The controls cover three narrower things:

1. Other users on the machine cannot reach the host.
2. A well-behaved but confused or buggy same-user client cannot ask the host to do something outside the protocol, such as naming a WAL path.
3. The host's own output does not leak confidential repository content into logs.

Anything beyond this, such as a malicious same-user process, is out of scope and is stated as residual risk in Table 11.

## Assets and actors

The host protects four assets from untrusted actors, and trusts only the daemon. Tables 1 and 2 list them.

| Asset | Why it matters |
| --- | --- |
| The WAL and its namespace | It is the repository's only structural history ([ADR section 4](../adr/0001-structural-history-on-echo.md#4-ownership-and-identity)) |
| The base worldline | Only the committed-history indexer may mutate it |
| The installed law package | The host runs only the Wesley-generated package |
| Repository content seen during observation | Subject to the confidentiality rules of [ADR section 6](../adr/0001-structural-history-on-echo.md#6-structural-observation-law) |

_Table 1. Assets. The WAL is the one asset that cannot be rebuilt, so most controls protect it._

| Actor | Trust |
| --- | --- |
| Graft daemon | Trusted; owns the registry and starts the host |
| Client session (agent or tool) | Authenticated as a session only; holds no indexer authority unless the daemon grants it |
| Another OS user | Untrusted |
| Another process of the same OS user | Not defended against (see above) |

_Table 2. Actors. Only the daemon is trusted, and a client session is never trusted with a role._

The protected assets are the WAL, the base worldline, the package and observed content, and the daemon is the one trusted actor.

## Scope of the analysis

Each surface is analysed with the STRIDE letters Spoofing, Tampering, Repudiation, Information disclosure, Denial of service and Elevation of privilege. A letter with no row is either not applicable, for the reason in Table 3, or covered by a row on another surface.

| Surface | Letters not given a row | Reason |
| --- | --- | --- |
| Endpoint | R | The endpoint carries no operation of its own; what ran is recorded by the occurrence record (D6) |
| Request contents | S | Session identity is fixed at connection time (E1, E2); a request body cannot name another identity (R4) |
| Diagnostics | S, E | Diagnostics are output only and accept no input, so there is nothing to impersonate or escalate |
| Managed state and lifecycle | S, R | State files carry no identity claim to spoof, and the occurrence record is the audit trail (D6), so no state file needs its own repudiation row |

_Table 3. STRIDE letters deliberately without a row, per surface. Each gap is a choice with a reason, not an omission._

The only letters left without a row are the ones whose threat is carried by another row or that do not apply for the reason given.

## Surfaces

The host exposes four surfaces: the endpoint, the request contents, the diagnostics, and the state and lifecycle the host and daemon manage. Tables 4 to 8 list their threats.

### Endpoint

The protocol runs over the host's stdin and stdout, a pipe the daemon owns. The only other reachable endpoint is the daemon's rendezvous endpoint, through which a second daemon finds the existing owner ([packet, Ownership](CORE_b1-echo-host.md#ownership)). The daemon, not the host, owns and enforces that endpoint.

| Id | STRIDE | Threat | Control (all proposed) |
| --- | --- | --- | --- |
| E1 | S, E | Another OS user connects to the rendezvous endpoint and speaks the protocol | The daemon owns the endpoint and checks the peer's user id on every accepted connection ([Table 5](#endpoint-ownership-and-peer-check)); a mismatch is a connection-level refusal before any frame |
| E2 | S | A stale or squatted endpoint path points at a hostile listener | The daemon creates the endpoint in the per-user directory and the client checks that the path is owned by the current user, is a socket and is not reached through a symlink; otherwise it refuses to connect |
| E3 | E | The endpoint listens on a network interface | The daemon and host never bind a network address; only a filesystem-local endpoint or an inherited pipe is allowed |
| E4 | D | A client floods requests or holds connections open | Finite limits declared in `hello` (frames, requests in flight, queued responses, response bytes); breach gives typed `exhausted`, never silent dropping |
| E5 | T | A second host takes the WAL lease through a different alias or after a crash | One WAL owner per namespace; a lock is never deleted to take ownership; unproven storage is refused ([packet, Ownership](CORE_b1-echo-host.md#ownership)) |
| E6 | S | A different binary, Echo pin or package answers `hello` | The client refuses any mismatch with `protocol-mismatch`; there is no fallback |
| E7 | I | `hello` discloses binary, pin and package identity to any peer that can connect | `hello` is answered only after the E1 peer check passes, so only the owning user sees identity; `hello` carries version identifiers and limits, never paths, hostnames, environment or repository names. E7 concerns the rendezvous endpoint only; the `hello` the daemon exchanges with the host over the stdin and stdout pipe has no peer check and is not covered here |

_Table 4. Endpoint threats and controls. The daemon owns the endpoint, so E1 and E2 are daemon controls and E7 depends on E1 passing first._

#### Endpoint ownership and peer check

T11b needs a concrete rule for E1 and E2. This subsection fixes the location, the peer check, the supported platforms and the form of the refusal, and the table lists them.

| Item | Rule |
| --- | --- |
| Owner | The Graft daemon creates, owns and enforces the rendezvous endpoint. The host never listens on it and never accepts a connection from it |
| Supported platforms | Linux and macOS. Any other platform is refused at daemon start, because no peer-credential check is defined there |
| Directory | A per-user directory `graft/run` under `$XDG_RUNTIME_DIR` on Linux when it is set, otherwise `~/.graft/run`; on macOS `~/.graft/run`. The daemon creates it with mode 0700 owned by the current user, and refuses to start if an existing directory has another owner or a wider mode. The socket path must fit the platform limit (104 bytes on macOS, 108 on Linux) or the daemon refuses to start |
| Socket | A Unix-domain socket created inside that directory with mode 0600 |
| Peer user id on Linux | `getsockopt(SO_PEERCRED)` on the accepted connection |
| Peer user id on macOS | `getpeereid(2)`, which reads the same credentials as `LOCAL_PEERCRED` |
| Check | The daemon compares the peer's effective user id with its own effective user id on every accepted connection |
| Refusal form | A connection-level refusal: the daemon closes the connection and writes no frame. The client sees end of stream before `hello` and reports an endpoint refusal. This is not the session refusal `unauthorized` ([packet Table 3](CORE_b1-echo-host.md#response-model)), which needs a session and a frame |

_Table 5. Endpoint ownership and peer check (proposed). Because the refusal comes before any frame, a refused peer learns nothing, including identity (E7)._

The daemon alone owns the endpoint and refuses other users at the connection, before any frame is exchanged.

### Request contents

Request contents are the fields a client sends once connected. The decoder is closed: a field that is not defined is refused, so a request can name only what the protocol allows.

| Id | STRIDE | Threat | Control (all proposed) |
| --- | --- | --- | --- |
| R1 | T, E | A request carries a WAL path, so the host opens or writes an attacker-chosen file | The decoder has no field for a WAL path; unknown fields are refused as `malformed` (depends on the strict decoder of T1). The host derives the path from the registration only |
| R2 | E | A request carries package bytes, so the host installs unreviewed law | The host installs only the package compiled in at build; no field carries package bytes (depends on the T2 conformance cases), and the build check proves the generated directory matches regeneration |
| R3 | E | A request carries an executable path, so the host runs attacker-chosen code | No field carries an executable path; the host never spawns a process named by a request |
| R4 | E | A client claims the indexer role to mutate the base worldline | The role is decided by the daemon at session creation and never read from a request body; a non-indexer mutation is refused `unauthorized` |
| R5 | T | A malformed or oversized frame corrupts parsing state | Strict one-line decoding under a byte limit; an oversized line is discarded while read and refused `frame-too-large`; integers beyond 2^53 - 1 are decimal strings |
| R6 | T, R | An occurrence identity is reused with different content, or replayed to repeat an effect | Reuse with a different binding is refused `occurrence-conflict`; a retry asks for the status of the same occurrence, so a replay costs a query, never a second effect |
| R7 | D | A request names a path or repository that is a symlink, alias or linked worktree to dodge the registry | The registry canonicalizes paths and treats aliases and linked worktrees as one registration; independent clones are separate registrations |
| R8 | I | A request reads another registration's history | Every request binds to one registration; the host refuses a request whose registration the session was not admitted to |
| R9 | I | An occurrence status query names an occurrence that belongs to another session or registration, to enumerate or read it | Status is answered only for an occurrence in the session's own admitted registration; an occurrence of another registration, and an unknown one, get the same refusal, so existence is not revealed |

_Table 6. Request-content threats and controls. R1 and R2 rely on the decoder and conformance work of T1 and T2, so T11b may not claim them as its own until those land; R1 to R3 are what T11b must then test directly._

Every request is bound to one registration and carries no path, bytes, executable or role, and a status query reveals nothing outside its own registration.

### Diagnostics

Diagnostics are the host's stderr and any log file. They are output only, so they can leak but cannot be used to impersonate or escalate (Table 3).

| Id | STRIDE | Threat | Control (all proposed) |
| --- | --- | --- | --- |
| D1 | I | Stderr or logs include file content, excluded paths or secrets | Diagnostics carry identities and codes, never repository content or excluded paths; confidential-file rules apply before data reaches any log ([ADR section 6](../adr/0001-structural-history-on-echo.md#6-structural-observation-law)) |
| D2 | I | A refusal or `rejected` outcome echoes the offending input back, leaking its content | Refusals carry a code and a named field or resource, not the raw input; the runtime obstruction attached to `rejected` is checked against the same rule |
| D3 | T | Diagnostic text is written to stdout and corrupts a frame | Stdout carries only protocol frames; all diagnostics go to stderr |
| D4 | I | Log files are readable by other users | The packet defines only stderr. If the daemon redirects it to a file, the daemon writes that file inside the per-user directory with mode 0600; the host writes no log file of its own |
| D5 | I | A crash dump or panic message includes request data | Panics are caught at the frame boundary and reported as a code; core dumps are not relied on, and this is residual risk against the same user |
| D6 | R | An operation leaves no trace, so a dispute about what ran cannot be settled | The durable occurrence record in the WAL is the audit trail; logs are not the record of truth |
| D7 | D | Unbounded stderr or log growth fills the disk | The daemon rotates or truncates a log file it owns at a fixed size, and the host writes a bounded line per event, never one line per byte of input |

_Table 7. Diagnostic threats and controls. The daemon, not the host, is the only writer of log files._

Diagnostics hold codes and identities only, and the daemon alone writes any log file, privately and with bounded size.

### Managed state and lifecycle

This surface covers resources and files that the host, daemon and client create and keep. It holds the strand allocation limit, the pending-occurrence record, the registry state files, corrupt storage and upgrade.

| Id | STRIDE | Threat | Control (all proposed) |
| --- | --- | --- | --- |
| M1 | D | A client allocates strands and contexts until memory is exhausted; the packet measures about 14 KB per fork, and Echo pins refuse the 65th | Allocation is refused with typed `exhausted` naming the resource on real exhaustion, and a read-only session never allocates; until the upstream strand work lands, divergent allocation is refused `unsupported` ([packet, Ownership](CORE_b1-echo-host.md#ownership)). A per-session allocation bound is proposed, not decided |
| M2 | T, I | The client's pending-occurrence record is read or altered by another user, so a retry replays or hides an occurrence | The record is stored in the per-user directory with mode 0600; a record of unexpected owner or mode is ignored and the retry asks the host for status, so the record is never the source of truth. `$XDG_RUNTIME_DIR` is usually cleared at logout, so the record can vanish; that is acceptable because a missing record falls back to the same status query |
| M3 | T, I | The registry state files in the daemon state directory are read or altered by another user, redirecting a registration to another namespace | The state directory and its files are created mode 0700 and 0600 and owned by the current user; the daemon refuses to start on a wrong owner or mode, and refuses a registry entry whose namespace it cannot prove it created |
| M4 | T, D | A corrupt or truncated WAL, manifest or package is served, or silently replaced by an empty history | The host fails closed: it refuses to serve, reports the corruption by code, and never initializes an empty history in place of one it cannot read ([packet, Ownership](CORE_b1-echo-host.md#ownership)) |
| M5 | T, E | During an upgrade the old binary is swapped for a hostile one, or two hosts overlap on the WAL | The upgraded host takes the lease only after the old one has released it or is proven dead; the daemon starts only a binary whose `hello` identity matches (E6). A same-user binary swap is residual risk (Table 11) |

_Table 8. Managed-state and lifecycle threats and controls. Files are protected by owner and mode, and recovery never trusts a record the host cannot verify._

State is kept private to the owning user, and anything the host cannot verify is refused rather than repaired.

## Controls that T11b must enforce

T11b implements the controls in Table 9, and each row names the evidence that fails when the control is missing. Rows that depend on other tasks name them, and rows owned elsewhere say so.

| Control | Threats | Evidence that would fail | Owner and dependency |
| --- | --- | --- | --- |
| The endpoint is restricted to the owning user | E1, E2, E3 | A test asserts the owner and mode of the directory (0700) and the socket (0600), and that a wrong-mode or squatted path is refused at start. A client-side case points the client at a path owned by another user, a non-socket and a symlink, and each is refused before any connection | T11b, automated on Linux and macOS |
| A peer of another user is refused at the connection | E1, E7 | A client running as a second OS user receives end of stream before any frame. CI on Linux creates the account with `useradd` and runs the client through `sudo -u`; on macOS this evidence is **manual**, recorded in the PR | T11b; Linux automated, macOS manual |
| Requests with WAL paths, package bytes or executable paths are refused | R1, R2, R3 | Each field, sent to the real host, gets a typed refusal and no effect | T11b, after T1 (decoder) and T2 (build check, conformance) |
| Indexer role is never taken from a request | R4 | The conformance Authorization group | T12 |
| Status of an occurrence outside the registration is refused alike | R8, R9 | A cross-registration status query gets the same refusal as an unknown occurrence | T6 and T12 |
| Frames, limits and stdout purity | E4, R5, D3 | The conformance Framing, Limits and Diagnostics groups | T3 |
| Exclusive ownership and upgrade handover | E5, M5 | The conformance Ownership group | T10 |
| `hello` identity mismatch fails closed | E6 | The conformance Compatibility group | T3 and T4 |
| Replay and conflicting reuse | R6, D6 | The conformance Occurrence group | T6 |
| Diagnostics hold no excluded content | D1, D2, D5 | The conformance Diagnostics group | T11b |
| Log files and state files are private | D4, D7, M2, M3 | A test asserts the owner and mode of every file the daemon creates (0600) and every directory (0700), and the bound on log size. The conformance Diagnostics group covers content and stdout purity only and cannot fail on a file mode, so this is a separate test | T11b |
| Corrupt storage fails closed | M4 | The conformance Corruption group | T7 |
| Allocation exhaustion is typed | M1 | The conformance Limits group, with allocation cases once strands exist | T13a and T13b |
| Path aliases collapse to one registration | R7 | The conformance Ownership group (alias and linked worktree cases) | T8 and T10 |

_Table 9. Enforcement handoff to T11b. Every threat maps to a control and to the evidence that would fail, and rows that another task owns say which task._

Every threat id appears in at least one row, and T11b owns only the rows that name it.

## Status of the controls

Table 10 says what makes each class of control real rather than proposed, so a reader can tell the design from the present.

| Class | Becomes implemented when |
| --- | --- |
| Endpoint controls (E1 to E3, E7) | T11b merges with the mode and second-user tests passing |
| Decoder and request controls (R1 to R9) | T1 and T2 land and T11b adds the typed refusals |
| Diagnostics and file controls (D1 to D5, D7, M2, M3) | T11b merges with the file-mode test passing |
| Occurrence controls (R6, D6) | T6 passes the conformance Occurrence group |
| Lifecycle controls (E5, E6, M4, M5, M1) | T7, T10, T13a and T13b pass their conformance groups |

_Table 10. When each class of control stops being proposed. Until then the rows above describe intent only._

No control here is implemented today.

## Residual risk

The host does not remove the risks in Table 11. Each has a stated reason and a mitigation outside the host.

| Risk | Why it stays | Mitigation outside the host |
| --- | --- | --- |
| A hostile same-user process reads or writes the WAL, signals the host or swaps the binary | The process boundary is no sandbox against the same user | Run Graft under a user that holds no untrusted code; treat the repository history as that user's data |
| A compromised daemon grants the indexer role | The daemon is the trusted root | Distribute only reviewed releases ([ADR section 10](../adr/0001-structural-history-on-echo.md#10-distribution-and-compatibility)) |
| A core dump or swap exposes memory | Same-user read access | Operator disk and swap protection |
| Multi-host shared storage | Exclusivity cannot be proven | Refused; not a supported configuration |
| Platforms other than Linux and macOS | No peer-credential check is defined | Refused at daemon start |

_Table 11. Risks the host does not remove. Each stays because the process boundary is no sandbox against the owning user._

These risks are accepted for the first release.

## Review checklist for new surfaces

A change that adds a request field, an endpoint or a diagnostic must add a row to Tables 4 to 8 in the same pull request, and a row to Table 9 saying which evidence fails without it. A request field that names a path, bytes or an executable is a protocol version change and needs a new review of this document.

A surface without a row here is a surface without a reviewed control.
