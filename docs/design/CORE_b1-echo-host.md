---
title: "B1': the Graft Echo host"
kind: design-packet
status: draft
legend: CORE
source_issue: flyingrobots/graft#313
governing_decision: docs/adr/0001-structural-history-on-echo.md
---

# B1': the Graft Echo host

Source issue: [flyingrobots/graft#313](https://github.com/flyingrobots/graft/issues/313)
Governing decision: [ADR 0001: Structural history on Echo](../adr/0001-structural-history-on-echo.md)
Background: [RFC 0001](../rfc/0001-structural-history-on-echo.md)
Legend: CORE

> [!IMPORTANT]
> This packet is a **draft** awaiting maintainer approval. It cites ADR 0001 as ratified on 2026-12-05. P0-A is decided, P0-C has approved an operating envelope for Echo `d1701c13`, and P0-B is rejected pending upstream work. ADR 0001 section 15 finalizes the production host design once this packet is approved. The task split is a proposal: none of the tasks is filed.

## Contents

- [Status of the inputs](#status-of-the-inputs)
- [Hill](#hill)
- [Host protocol](#host-protocol)
- [Ownership](#ownership)
- [Authorship and the build check](#authorship-and-the-build-check)
- [Conformance suite](#conformance-suite)
- [What can start now, and what waits](#what-can-start-now-and-what-waits)
- [Acceptance criteria](#acceptance-criteria)
- [Playback questions](#playback-questions)
- [Non-goals](#non-goals)
- [Proposed task split](#proposed-task-split)
- [Open questions resolved in this draft](#open-questions-resolved-in-this-draft)

## Status of the inputs

B1' depends on three P0 gates; two are settled and one waits on upstream work. Table 1 records each input as of 2026-12-05, so a reader can tell which parts of this packet rest on evidence and which on assumption.

| Input | State | Effect on B1' |
| --- | --- | --- |
| P0-A, generated-package registration ([#306](https://github.com/flyingrobots/graft/issues/306)) | Decided yes, with the [section 8.1](../adr/0001-structural-history-on-echo.md#81-authorship) scope; reproducible registration on the chosen pin still to be shown | The host may enable `native_rule_bootstrap` only to install the generated package |
| P0-B, governed graph read ([#307](https://github.com/flyingrobots/graft/issues/307)) | Reject at Echo `d1701c13`: installation refuses `graphReads` packages, and only outgoing-edge reads exist | Governed reads wait on [flyingrobots/echo#1439](https://github.com/flyingrobots/echo/issues/1439) (ruled: traversal in scope, with conditions) and [flyingrobots/echo#1440](https://github.com/flyingrobots/echo/issues/1440) (implementation, not started) |
| P0-C, bulk and fork feasibility ([#308](https://github.com/flyingrobots/graft/issues/308)) | Approved: an operating envelope for Echo `d1701c13` (Table 1a) | Sets the host's batch, write-rate, recovery and sharding limits; strands stay lazy-only on this pin |
| Strand count ([#325](https://github.com/flyingrobots/graft/issues/325)) | Decided: no strand-count limit; ADR 0001 amended | The host never caps strands by count; only typed exhaustion refuses |
| Unbounded strands upstream | [echo#1404](https://github.com/flyingrobots/echo/issues/1404), [#1406](https://github.com/flyingrobots/echo/issues/1406), [#1407](https://github.com/flyingrobots/echo/issues/1407), [#1409](https://github.com/flyingrobots/echo/issues/1409); prerequisites [#1412](https://github.com/flyingrobots/echo/issues/1412), [#1418](https://github.com/flyingrobots/echo/issues/1418) | Typed resource-exhaustion refusal for strand allocation waits on these |
| Legacy writer inventory ([report](../audit/2026-12-04_git-warp-sidecar-writer-inventory.md)) | Complete for the sidecar | Not a B1' input; it feeds B7. Listed so that no one reads it as a host prerequisite |

_Table 1. Inputs to B1' on 2026-12-05. P0-A and P0-C are settled; production host work waits only for this packet's approval, and governed reads also wait for echo#1440._

P0-C measured Echo `d1701c13` on an Apple M5 Pro shared machine and approved the envelope in Table 1a. The envelope describes what that pin supports; it is not a limit Graft imposes ([ADR section 5](../adr/0001-structural-history-on-echo.md#5-strands-retention-and-divergence)). It holds only at that pin and is re-measured when the pin moves.

| Quantity | Envelope at Echo `d1701c13` |
| --- | --- |
| Facts per tick | 3,000 or fewer recommended; 30,000 hard |
| State per WAL root | 100k nodes or fewer (about 0.5 GiB resident, about 110 MB of WAL, recovery within 6 s); larger repositories are sharded |
| WAL growth | Budget 400 bytes per fact; Echo has no compaction yet |
| Write rate | 100 operations per second or fewer per root, single writer (fsync-bound at about 110) |
| Strands | Lazy only (D12); no eager per-context forks until [echo#1404](https://github.com/flyingrobots/echo/issues/1404), [#1406](https://github.com/flyingrobots/echo/issues/1406) and [#1407](https://github.com/flyingrobots/echo/issues/1407) land |
| Recovery | Budget 65 µs per node; the host re-admits or reports `AcceptedPending` submissions |

_Table 1a. The P0-C operating envelope, approved on 2026-12-05. The measurements use synthetic 64-byte facts, at most three repetitions, and no power-loss, concurrent-writer or multi-root tests._

Two P0-C findings shape the host directly. A crash after WAL acknowledgement leaves the operation `AcceptedPending`, which Echo does not finish by itself, so the host re-admits or reports it (T7). Each retained fork clones the runtime and provenance, about 14 KB per source node, and the pin refuses the 65th fork recorded in a WAL root with an unrelated message. On this pin the host never reaches that refusal: it refuses every divergent-context allocation `unsupported` (T13a). Mapping a fork-capacity refusal to `exhausted` belongs to T13b, and only if such a refusal still exists after echo#1404 and the related issues land.

The packet therefore designs the whole host. Only the protocol specification and its fake-backed conformance suite could land before P0-C settled; production host work waits for this packet's approval, and graph reads also wait for echo#1440.

## Hill

A Graft maintainer can start the Graft daemon on a registered repository and see exactly one native Echo host own that repository's history. The host speaks a versioned, framed protocol that the TypeScript side drives through the same conformance suite it runs against a fake. It installs only the Wesley-generated package, refuses everything it does not understand, and gives every operation one durable occurrence identity whose outcome survives a crash. When echo#1440 lands, governed structural reads plug into this host without changing its protocol envelope, ownership model or occurrence law.

The hill is the B1 row of [Table 11.1](../adr/0001-structural-history-on-echo.md#11-verification-and-gate-settlement): protocol conformance, exclusive ownership, occurrence recovery, authorization and fail-closed compatibility.

## Host protocol

TypeScript and the native host exchange framed JSON Lines over the host's stdin and stdout ([ADR section 8.2](../adr/0001-structural-history-on-echo.md#82-transport-and-occurrences)). Jim's host (`native/jedit-echo-host` in [flyingrobots/jim-editor](https://github.com/flyingrobots/jim-editor), formerly jedit, inspected at `b701341`) is the corridor model: its `src/frame.rs` reads one line under a byte limit, discards an oversized line while it reads, and recovers the request id from the first 512 bytes so the refusal can be correlated. Graft adopts that framing and adds the rules Jim's protocol leaves implicit.

The machine-readable specification is [`schemas/graft-echo-host.v1.schema.json`](../../schemas/graft-echo-host.v1.schema.json), with valid and invalid vectors in [`schemas/graft-echo-host.v1.vectors.jsonl`](../../schemas/graft-echo-host.v1.vectors.jsonl). The schema records the frame and queue byte limits T1 sets (`x-limits`): a host declares values inside those maxima in `hello`.

### Envelope and versioning

Every frame is one UTF-8 JSON object on one line. Table 2 lists the envelope fields.

| Field | Direction | Rule |
| --- | --- | --- |
| `protocol` | both | Exact protocol identifier and version, for example `graft-echo-host/1`. A mismatch is refused, never negotiated down |
| `requestId` | both | Transport correlation only; unique per connection; not durable and never an occurrence identity. The value 0 is reserved for refusals of frames whose `requestId` cannot be read, and a client never sends it |
| `kind` | request | Closed set of operation kinds; an unknown kind is a typed refusal |
| `occurrence` | request, for mutations | The durable occurrence identity (see below) |
| `stage` | response | One of the outcome stages in Table 4 |
| `body` | both | Strictly decoded: unknown fields refused, integers beyond 2^53 − 1 carried as decimal strings, bytes as lowercase hex, canonical key order for anything that is digested |

_Table 2. Protocol envelope. Correlation and occurrence identity are separate fields so a retry can never confuse them._

### Response model

Each request receives one or more response frames carrying its `requestId`. Intermediate frames report progress through the stages `received` and `admitted`; exactly one frame is terminal, and it carries `"final": true` with one of `settled`, `committed`, `published`, `refused`, `deferred` or `indeterminate`. No frame for that `requestId` follows the terminal one. A request whose `requestId` is already in flight on the connection is refused with `duplicate-request` and does not disturb the original; a `requestId` may be reused only after its terminal frame. A frame whose `requestId` cannot be read is refused with the reserved `requestId` 0, as in Jim's host; T1's schema reserves 0 and rejects it in client requests.

Every `refused` frame carries a `code` from one closed set, listed in Table 3.

| Code | Meaning |
| --- | --- |
| `protocol-mismatch` | `hello` found a different protocol, binary, Echo pin or package identity |
| `malformed` | The frame failed strict decoding |
| `frame-too-large` | The frame exceeded the declared byte limit |
| `unknown-kind` | The operation kind is not in the protocol |
| `duplicate-request` | The `requestId` is already in flight |
| `occurrence-conflict` | The occurrence identity is already bound to a different repository, context, operation, basis or input digest |
| `unauthorized` | The session may not perform the operation, including a base-worldline mutation from a non-indexer |
| `exhausted` | A real resource ran out; `resource` names it |
| `unsupported` | The operation is defined but the pinned runtime cannot perform it, such as divergent-context allocation before the upstream strand work |
| `rejected` | The generated law refused the operation; the runtime's obstruction is attached |

_Table 3. Refusal codes. The set is closed: a new code is a protocol version change._

`deferred` uses the same shape with its own reason. A refusal is an outcome, not a transport failure, so the connection stays open after it.

The response model gives every request exactly one terminal answer and every refusal one code from a closed set.

The first exchange is a `hello` in which the host reports its protocol version, its binary identity, the pinned Echo revision and the identity of the generated package it installed. TypeScript refuses to proceed if any of them differs from what the release expects ([ADR section 10](../adr/0001-structural-history-on-echo.md#10-distribution-and-compatibility)); there is no fallback. Stdout carries only protocol frames; diagnostics go to stderr and are subject to the confidentiality rules of [ADR section 6](../adr/0001-structural-history-on-echo.md#6-structural-observation-law).

Limits are finite and declared in `hello`: maximum frame bytes, maximum requests in flight, maximum queued responses and maximum response bytes. When a limit is reached the host refuses with a typed `exhausted` outcome naming the limit; it never drops a frame silently. Batch and write-rate defaults stay inside Table 1a for the pinned Echo revision; frame and queue byte limits are set by T1 and checked by T2.

### Occurrence identity

An occurrence is one submission of one operation, bound to its repository registration, context, operation identity, expected basis where one applies, and the digest of its canonical input. TypeScript mints the occurrence identity before the first send and persists it with the request. Reusing an occurrence identity with a different binding is refused as a conflict. After a timeout, disconnect or lost response, TypeScript asks the host for the status of the same occurrence; it never mints a new one to retry an ambiguous submission.

```mermaid
sequenceDiagram
    participant TS as TypeScript client
    participant H as Native host
    participant W as Echo WAL
    TS->>H: submit (occurrence O, input digest D)
    H-->>TS: stage received
    H->>W: append O
    W-->>H: durable
    H-->>TS: stage admitted
    Note over TS,H: connection lost before settlement
    TS->>H: status (occurrence O)
    H-->>TS: stage committed, or indeterminate with recovery pending
```

_Figure 1. Resolving an interrupted occurrence. The client asks about the same occurrence after a lost connection; it never resubmits under a new identity._

The host stores the durable occurrence record (identity, binding and latest stage) in the Echo WAL for the repository's namespace, admitted in the same append as the operation, so the record and its effect recover together. The client keeps its own pending-occurrence record in the daemon's state directory until it receives a terminal stage. The host keeps an occurrence record for as long as the effect it describes is part of retained history; it is never discarded while a client could still ask about it, and its retirement follows the retention law that B6 settles.

A lost response therefore costs a status query, never a duplicate effect.

### Outcome stages

Responses report the stage the operation has reached, using the pinned runtime's actual contract. Table 4 maps the ADR's stages to protocol values.

| ADR stage ([Table 8.1](../adr/0001-structural-history-on-echo.md#82-transport-and-occurrences)) | `stage` value | Meaning to the client |
| --- | --- | --- |
| Receipt of request | `received` | Nothing durable yet; safe to ask status, not to assume failure |
| Durable admission | `admitted` | WAL acknowledged; not a committed effect |
| Settlement | `settled` | The runtime decided the operation |
| Committed effect | `committed` | The effect is part of history |
| Domain publication | `published` | A basis is published (B3; reserved in B1') |
| Refusal, deferral | `refused`, `deferred` | Typed outcomes with a code from Table 3 |
| Indeterminate | `indeterminate` | Unknown; resolved through status or recovery, never guessed |

_Table 4. Outcome stages on the wire. `admitted` and `committed` are distinct values so no surface can mistake a WAL acknowledgement for an effect._

The protocol is small, strict and versioned, and it keeps transport correlation apart from the durable occurrence that recovery depends on.

## Ownership

One registered repository has one history, one WAL owner and one base-worldline writer ([ADR section 4](../adr/0001-structural-history-on-echo.md#4-ownership-and-identity)). This section assigns those roles to processes.

The Graft daemon owns the repository registry, host lifecycle, request routing and context admission. It runs one host process per registered repository, and each registration maps to exactly one storage namespace. A second daemon that finds the repository owned rendezvouses with the existing owner or refuses; it never starts a second host. The registry is durable and handles canonical paths, aliases, linked worktrees, relocation and independent clones as the ADR's section 4.1 requires; independent clones are separate registrations.

The host owns the Echo runtime and the WAL lease for its namespace. The lease is necessary but not sufficient: exclusivity is tested across aliases, concurrent startup, host and daemon death and restart, recovery and upgrades (an upgraded host takes the lease only after the old one has released it or is proven dead), and storage where exclusivity is unproven (including multi-host shared storage) is refused. A lock is never deleted to take ownership. The host enforces the committed-history indexer's exclusive right to mutate the base worldline through its admission boundary; it never trusts a role string the client sends. A corrupt WAL, manifest or package fails closed: the host refuses to serve and reports the corruption, and it never initializes an empty history in place of one it cannot read.

Contexts and strands follow D12 and [ADR section 5](../adr/0001-structural-history-on-echo.md#5-strands-retention-and-divergence). A client session carries transport and admission authority; a workspace is a separate identity. A read-only session never allocates a strand. A divergent context obtains a strand lazily, at an exact published fork coordinate, and keeps it across reconnection. Graft imposes no count limit on strands: allocation is refused only on real resource exhaustion, as a typed refusal naming the resource. Until the upstream strand work lands, the host refuses divergent-context allocation with the `unsupported` code rather than imposing a cap.

Ordinary requests never carry WAL paths, package bytes or executable paths, and the host's local endpoint is restricted to the owning user. The threat model, which treats the process boundary as no sandbox against the same operating-system user, is written down as part of B1'.

The daemon decides which host runs; the host alone touches the WAL; and strands exist only where a context actually diverges.

## Authorship and the build check

The host installs exactly one law package: the Wesley-generated, verified Graft package, through `TrustedRuntimeHost::register_contract_package`, with `native_rule_bootstrap` enabled for that purpose only ([section 8.1](../adr/0001-structural-history-on-echo.md#81-authorship), decided in #306; this is the M03 scope that [RFC 0001](../rfc/0001-structural-history-on-echo.md) marked CRITICAL). Jim's host enables the same feature at Echo `1aac89b8` (`Cargo.toml` line 21).

A build check enforces the scope, because matching constructor names in review does not prove there is no bypass. The generated directory is `native/graft-echo-host/src/generated/`: Wesley writes every file in it, each file carries a generated header naming the pinned inputs, and nothing else lives there. Everything else under `native/graft-echo-host/` (including `build.rs` and `tests/`) is host source.

The check is a Node script, `scripts/check-echo-host-authorship.mjs`, run in CI and by the host's `cargo` test target. It parses host source with `syn` through a small companion binary (`cargo run -p graft-echo-host-lint`) rather than with regular expressions, and it fails when host source:

- imports any `warp-core` or Echo crate path not on a reviewed allowlist, so a new upstream API is forbidden until reviewed;
- calls any forbidden method, by name and regardless of receiver type: `worldlines`, `worldlines_mut`, `provenance`, `register_rule`, `register_handler`, `register_observer`, `apply_patch` and `store_mut`;
- constructs `ContractQueryObserver`, `AuthoredObserverPlan` or any type implementing a rule, handler or observer trait;
- or when `src/generated/` differs byte for byte from regeneration at the pinned Wesley inputs.

The forbidden-method list covers the direct worldline reads P0-B found in Jim's host (`native/jedit-echo-host/src/contract.rs:315` and `src/host.rs:455` in flyingrobots/jim-editor at `b701341`), which section 8.3 forbids for Graft. The method names are matched by name so that a call through a re-export or a trait alias is still caught; a false positive is resolved by renaming the host's own method, never by an exemption. The method and type lists above are the initial set; the task that builds the check finalizes them against the pinned `warp-core` API, and only by adding names. Transport, lifecycle and validation plumbing are allowed. The exception, and the check's allowance for it, are removed when Echo installs packages without the feature or Ambyte replaces the package.

The host can run only the law Wesley generated, and the build proves it on every change.

## Conformance suite

One protocol conformance suite, written in TypeScript, drives a transport interface. Two implementations pass it: a fake host in TypeScript and the real native host behind a process transport. The fake exists so the client and adapters can be tested fast and deterministically; it is never authoritative and never ships as a runtime path.

The existing `src/adapters/fake-echo-kernel-transport.ts` models the byte-level kernel seam from an earlier slice, not this protocol. The suite targets the new host protocol, and the old fake is retired once its tests move onto the new one.

Table 5 lists the case groups. Cases that need a real WAL or process death run only against the real host and are marked so; every other case runs against both.

| Group | Covers | Fake | Real |
| --- | --- | --- | --- |
| Framing | Oversized frames, partial lines, invalid UTF-8, non-object JSON, stdout purity | yes | yes |
| Envelope | Version mismatch, unknown kind, unknown field, numeric and byte encoding | yes | yes |
| Limits | In-flight, queue and response limits produce typed `exhausted` | yes | yes |
| Occurrence | Conflicting reuse refused, status of a known occurrence, unknown occurrence | yes | yes |
| Stages | Each Table 4 stage reachable and distinct | yes | yes |
| Compatibility | Binary, Echo pin or package identity mismatch fails closed at `hello` | yes | yes |
| Crash recovery | Kill before and after admission and after commit before response; outcome recovered or `indeterminate` | no | yes |
| Ownership | Concurrent start, alias path, linked worktree, stale lease after host death, daemon death and restart, upgrade handover | no | yes |
| Corruption | A corrupt WAL, manifest or package fails closed and never initializes empty history | no | yes |
| Diagnostics | Stderr and logs carry no excluded paths or content; stdout carries only frames | yes | yes |
| Authorization | Client-supplied indexer role ignored; non-indexer base mutation refused | yes | yes |

_Table 5. Conformance groups. The fake and the real host must agree wherever both run; the real-only groups are the ones a fake cannot honestly model._

A conformance case that passes on the fake and fails on the real host is a defect in the fake or the host, never a reason to skip the case.

## What can start now, and what waits

P0-B found no governed graph-read path at Echo `d1701c13`: installation refuses `graphReads` packages, and a dead-symbol query needs incoming-edge reads that do not exist. ADR section 8.3 forbids the only alternative, an unrestricted host observer labelled as governed. So every operation that reads the structural graph waits on echo#1440, and echo#1440 waits on echo#1439's conditions.

Graph reads are not the only gate. [ADR section 11](../adr/0001-structural-history-on-echo.md#11-verification-and-gate-settlement) lets spikes and preparatory tests run while a gate is open but prohibits dependent production work; [section 15](../adr/0001-structural-history-on-echo.md#15-immediate-work), step 4, finalizes the production host design only after the P0 gates settle; and the P0-C row of Table 11.1 requires its deployment envelope and performance ceilings to be approved before dependent production design. B1' work therefore falls into three waves, shown in Table 6.

| Wave | Starts when | Work |
| --- | --- | --- |
| Preparatory | Now; the only tasks that could land before P0-C | The protocol v1 specification and test vectors; the conformance suite against a TypeScript fake host |
| Production host | This packet is approved (P0-C has settled) | Native host skeleton, package registration, build check, occurrences and recovery, registry, host lifecycle, WAL lease, threat model, indexer role, read-only admission |
| Governed reads | Additionally, echo#1440 lands and P0-B passes on its pin | Reference-count and dead-symbol queries, reading envelopes with real coverage, `StructuralReadingPort` backed by the host |

_Table 6. When each part of B1' may start. The preparatory wave needed no P0 result; the production wave needs the approved packet, and governed reads need echo#1440 as well._

None of the production-host wave reads the graph, so it does not wait for echo#1440. Its read surface is limited to what the installable subset already allows (node-atom reads) and to host status; it returns no structural answer, so no surface can mistake it for a governed graph read. When echo#1440 lands, P0-B is re-run on the new pin, and the read task is unblocked.

## Acceptance criteria

B1' is accepted when the evidence in Table 7 exists at one pinned Echo revision, one generated-package identity and one host binary.

| Criterion | Evidence |
| --- | --- |
| Protocol conformance | The suite in Table 5 passes against the fake and the real host |
| Authorship | The build check fails on a seeded hand-written rule, observer and direct worldline read, and passes on the clean tree; regeneration matches |
| Exclusive ownership | Ownership cases pass: two daemons, alias paths, linked worktrees, a killed host, daemon death and restart, and an upgrade handover never yield two WAL owners; unsupported storage is refused |
| Corruption | A corrupt WAL, manifest or package fails closed, and no empty history is ever initialized in its place |
| Diagnostic confidentiality | Stderr diagnostics and logs pass the confidentiality cases: no excluded path or content appears |
| Occurrence recovery | Crash-injection cases recover the original occurrence's outcome or report `indeterminate`; no duplicate effect after replay |
| Authorization | A client cannot mutate the base worldline by claiming the indexer role |
| Fail-closed compatibility | A mismatched binary, pin or package is refused at `hello` with no fallback |
| Context isolation | A read-only session allocates no strand; before the upstream strand work, divergent allocation is refused `unsupported`; after it, allocation is refused only as `exhausted`, never capped by count |
| Governed reads | Blocked: P0-B re-run passes on a pin that includes echo#1440 |

_Table 7. Acceptance evidence for B1'. The last row keeps the gate open until governed reads exist, even when every other row passes._

## Playback questions

These questions check the design with a maintainer and with an agent before it is finalized.

1. A host dies after WAL admission but before replying. What does the client see on reconnect, and what does it do?
2. Two terminals start the daemon on the same repository through a symlinked path. Which one owns the host, and what does the other report?
3. Where does the build check fail if someone adds an observer that walks `runtime.worldlines()`?
4. A read-only agent session connects. Does it cost a strand?
5. Strand allocation hits real memory exhaustion. What does the agent receive, and what happens to existing strands?
6. A release ships a host built against a different Echo pin. At what point does Graft refuse, and is there any fallback?
7. P0-C found that each fork clones the runtime and that the pin refuses the 65th fork in a WAL root. What does the 65th divergent context receive? On `d1701c13`, the same as the first: `unsupported`, because the host allocates no divergent strand on this pin, so the 65th fork never happens. After the upstream strand work, T13b decides whether any remaining capacity refusal maps to `exhausted`.
8. A client sends a second request with an in-flight `requestId`. What happens to each request?

_Answers are recorded in this section when the packet is approved._

## Non-goals

- Governed structural reads, until echo#1440 lands and P0-B passes.
- Construction and publication law (B3) and resumable indexing (B3a); `published` is reserved but unused.
- Lifecycle choice, distribution and platform packages (B2).
- Retained observations and strand retirement policy (B6); B1' only refuses safely.
- Migration from git-warp and authority cutover (B7, B8).
- A shared Jim and Graft host or WAL; shared infrastructure is extracted only after both show common invariants (S5).
- Any numeric strand cap, a general RPC framework or multi-host storage.

B1' delivers a host that owns history safely; what the history says is later gates' work.

## Proposed task split

The tasks below each have one outcome, so Taskalisk can schedule and verify them independently. They are proposals for approval and are **not filed**. Table 8 lists them. "Packet" means this packet merged as a draft; "Final" means this packet approved now that P0-C ([#308](https://github.com/flyingrobots/graft/issues/308)) has settled, which every production task requires under ADR sections [11](../adr/0001-structural-history-on-echo.md#11-verification-and-gate-settlement) and [15](../adr/0001-structural-history-on-echo.md#15-immediate-work).

| Id | Title | Outcome | Prerequisites |
| --- | --- | --- | --- |
| T1 | Specify the Graft Echo host protocol v1 | A JSON Schema and test vectors define the envelope, `hello`, limits, response model, refusal codes, occurrence and stage fields. | Packet |
| T2 | Build the shared host conformance suite on a fake host | The Table 5 cases that a fake can model pass against a TypeScript fake host behind a transport interface. | T1 |
| T3 | Create the native host skeleton | A pinned Rust host binary passes the framing, envelope, limits, compatibility and diagnostics groups of the suite through a process transport. | T2; Final |
| T4 | Register the generated package under the M03 scope | The host installs the Wesley-generated package through `register_contract_package`, reproducibly on the chosen pin (the evidence P0-A still lacks), and reports its identity in `hello`. Evidence: reproducible registration on `d1701c13` shown by T4 ([#380](https://github.com/flyingrobots/graft/issues/380)): two clean generations are byte-identical. | T3 |
| T5 | Forbid hand-written rules with a build check | The authorship check fails on seeded rule, observer, forbidden-method and regeneration violations and passes on the clean tree. | T4 |
| T6 | Give each operation a durable occurrence | Occurrence binding, `occurrence-conflict` refusal and a status operation pass the occurrence and stages groups, proved with a generated mutation. | T4 |
| T7 | Recover occurrences after a host crash | Crash-injection and corruption cases recover each outcome, report `indeterminate`, or fail closed, with no duplicate effect and no empty history. | T6 |
| T8 | Register repositories durably | The daemon's registry maps each repository to one namespace, handling aliases, linked worktrees, relocation and independent clones. | Final |
| T9 | Run one daemon-owned host per repository | The daemon starts, routes to and stops one host per registration, and a second daemon rendezvouses or refuses. | T3, T8 |
| T10 | Prove WAL lease exclusivity | The ownership group passes, including daemon death and restart and upgrade handover, and unsupported storage is refused. | T9 |
| T11a | Document the host threat model | A threat model covering same-user access, endpoint exposure, request contents and diagnostics is reviewed and checked in. | Final |
| T11b | Enforce the host threat model | The endpoint is restricted to the owning user, and requests carrying WAL paths, package bytes or executable paths are refused. | T9, T11a |
| T12 | Enforce the indexer role at host admission | Only the daemon's committed-history indexer path can mutate the base worldline; a client-supplied role is refused `unauthorized`. | T6, T9 |
| T13a | Admit read-only sessions without strands | A read-only session never allocates a strand, and a divergent-context allocation is refused `unsupported`. | T12 |
| T13b | Allocate strands lazily with typed exhaustion | Divergent contexts fork lazily at a published coordinate, keep it across reconnection, and are refused only as `exhausted`, with no count limit. | T13a; echo#1404, #1406, #1407, #1409, #1412, #1418 |
| T14 | Serve governed structural reads through the host | `StructuralReadingPort` answers reference-count and dead-symbol queries through installed `graphReads` packages with full reading envelopes. | T7, T12; echo#1440; P0-B re-run |

_Table 8. Proposed B1' tasks. Only T1 and T2 could land before P0-C; every other task needs the approved packet, T13b also needs the upstream strand work, and T14 needs echo#1440._

```mermaid
flowchart LR
    P[Packet] --> T1 --> T2 --> T3
    F[Final: packet approved] --> T3
    F --> T8
    F --> T11a
    T3 --> T4
    T4 --> R[P0-A reproducible registration shown]
    T4 --> T5
    T4 --> T6 --> T7
    T8 --> T9
    T3 --> T9
    T9 --> T10
    T9 --> T11b
    T11a --> T11b
    T6 --> T12
    T9 --> T12
    T12 --> T13a --> T13b
    U1[echo strand work] --> T13b
    T7 --> T14
    T12 --> T14
    U3[echo#1440 and P0-B re-run] --> T14
```

_Figure 2. Dependencies among the proposed tasks. T1 and T2 run now as preparation; the approved packet gates every production task, T4 produces the reproducible-registration evidence P0-A still lacks, and the upstream blockers enter only at T13b and T14._

Filing these needs separate approval, and their Taskalisk edges are added once the upstream issues are linked.

## Open questions resolved in this draft

Writing the packet raised six questions that the inputs answer. Table 9 records each answer and its source so that a reviewer can check it.

| Question | Resolution | Source |
| --- | --- | --- |
| What does "M03 scope" mean? | The RFC's item M03: a narrow `native_rule_bootstrap` exception, limited to installing the generated package | RFC 0001 M03; ADR section 8.1; #306 |
| One runtime per repository, or per namespace? | Both: each registration maps to exactly one namespace and one host | ADR sections 4.1 and 4.2, D7 |
| Is there a strand count limit, as the previous edition reported at 64? | No. Graft imposes none; only typed exhaustion refuses. The 64-fork ceiling P0-C measured is a property of the pin and is never reached, because divergent allocation is refused `unsupported` there; T13b maps any capacity refusal that survives the upstream work to `exhausted` | ADR section 5 and D12; #325; #308 |
| What limits does the host enforce on this pin? | The P0-C envelope in Table 1a, as defaults for Echo `d1701c13` | #308 |
| Does the existing fake kernel transport serve as the conformance fake? | No. It models the earlier byte-level seam; a new fake implements this protocol | `src/adapters/fake-echo-kernel-transport.ts` |
| Can B1' land before echo#1440? | Only partly. T1 and T2 start now; the production tasks start once this packet is approved; the gate stays open until T14 | P0-B findings on #307; ADR sections 8.3, 11 and 15 |

_Table 9. Resolved questions. Each answer cites the decision it rests on rather than a new choice._

One decision remains open: maintainer approval of this packet, which finalizes it and unblocks T3 through T13a. T4 then supplies the reproducible-registration evidence that P0-A still lacks. T13b still waits on the upstream strand work and T14 on echo#1440.
