---
title: "B1': the Graft Echo host"
kind: design-packet
status: draft
legend: CORE
source_issue: flyingrobots/graft#313
governing_decision: docs/adr/0001-structural-history-on-echo.md
finalize_after: "P0-C (flyingrobots/graft#308)"
---

# B1': the Graft Echo host

Source issue: [flyingrobots/graft#313](https://github.com/flyingrobots/graft/issues/313)
Governing decision: [ADR 0001: Structural history on Echo](../adr/0001-structural-history-on-echo.md)
Background: [RFC 0001](../rfc/0001-structural-history-on-echo.md)
Legend: CORE

> [!IMPORTANT]
> This packet is a **draft**. ADR 0001 section 15 requires the production host design to be finalized only after the P0 gates settle. P0-A is decided and P0-B is rejected pending upstream work; P0-C ([flyingrobots/graft#308](https://github.com/flyingrobots/graft/issues/308)) has not run. Every numeric limit below is provisional until P0-C reports, and the task split is a proposal: none of the tasks is filed.

## Contents

- [Status of the inputs](#status-of-the-inputs)
- [Hill](#hill)
- [Host protocol](#host-protocol)
- [Ownership](#ownership)
- [Authorship and the build check](#authorship-and-the-build-check)
- [Conformance suite](#conformance-suite)
- [What echo#1440 blocks](#what-echo1440-blocks)
- [Acceptance criteria](#acceptance-criteria)
- [Playback questions](#playback-questions)
- [Non-goals](#non-goals)
- [Proposed task split](#proposed-task-split)
- [Open questions resolved in this draft](#open-questions-resolved-in-this-draft)

## Status of the inputs

B1' depends on three P0 gates, and only one has a usable answer. Table 1 records each input as of 2026-12-05, so a reader can tell which parts of this packet rest on evidence and which on assumption.

| Input | State | Effect on B1' |
| --- | --- | --- |
| P0-A, generated-package registration ([#306](https://github.com/flyingrobots/graft/issues/306)) | Decided yes, with the [section 8.1](../adr/0001-structural-history-on-echo.md#81-authorship) scope; reproducible registration on the chosen pin still to be shown | The host may enable `native_rule_bootstrap` only to install the generated package |
| P0-B, governed graph read ([#307](https://github.com/flyingrobots/graft/issues/307)) | Reject at Echo `d1701c13`: installation refuses `graphReads` packages, and only outgoing-edge reads exist | Governed reads wait on [flyingrobots/echo#1439](https://github.com/flyingrobots/echo/issues/1439) (ruled: traversal in scope, with conditions) and [flyingrobots/echo#1440](https://github.com/flyingrobots/echo/issues/1440) (implementation, not started) |
| P0-C, bulk and fork feasibility ([#308](https://github.com/flyingrobots/graft/issues/308)) | Not run | Frame, queue and batch limits and the fork-cost envelope are provisional |
| Unbounded strands upstream | [echo#1404](https://github.com/flyingrobots/echo/issues/1404), [#1406](https://github.com/flyingrobots/echo/issues/1406), [#1407](https://github.com/flyingrobots/echo/issues/1407), [#1409](https://github.com/flyingrobots/echo/issues/1409); prerequisites [#1412](https://github.com/flyingrobots/echo/issues/1412), [#1418](https://github.com/flyingrobots/echo/issues/1418) | Typed resource-exhaustion refusal for strand allocation waits on these |
| Legacy writer inventory ([report](../audit/2026-12-04_git-warp-sidecar-writer-inventory.md)) | Complete for the sidecar | Not a B1' input; it feeds B7. Listed so that no one reads it as a host prerequisite |

_Table 1. Inputs to B1' on 2026-12-05. Only P0-A is settled; the host skeleton can proceed, and governed reads cannot._

The packet therefore designs the whole host but splits the work so that the parts that need no graph read can land first.

## Hill

A Graft maintainer can start the Graft daemon on a registered repository and see exactly one native Echo host own that repository's history. The host speaks a versioned, framed protocol that the TypeScript side drives through the same conformance suite it runs against a fake. It installs only the Wesley-generated package, refuses everything it does not understand, and gives every operation one durable occurrence identity whose outcome survives a crash. When echo#1440 lands, governed structural reads plug into this host without changing its protocol envelope, ownership model or occurrence law.

The hill is the B1 row of [Table 11.1](../adr/0001-structural-history-on-echo.md#11-verification-and-gate-settlement): protocol conformance, exclusive ownership, occurrence recovery, authorization and fail-closed compatibility.

## Host protocol

TypeScript and the native host exchange framed JSON Lines over the host's stdin and stdout ([ADR section 8.2](../adr/0001-structural-history-on-echo.md#82-transport-and-occurrences)). Jim's host (`native/jedit-echo-host` in [flyingrobots/jim-editor](https://github.com/flyingrobots/jim-editor), inspected at `b701341`) is the corridor model: its `src/frame.rs` reads one line under a byte limit, discards an oversized line while it reads, and recovers the request id from the first 512 bytes so the refusal can be correlated. Graft adopts that framing and adds the rules Jim's protocol leaves implicit.

### Envelope and versioning

Every frame is one UTF-8 JSON object on one line. Table 2 lists the envelope fields.

| Field | Direction | Rule |
| --- | --- | --- |
| `protocol` | both | Exact protocol identifier and version, for example `graft-echo-host/1`. A mismatch is refused, never negotiated down |
| `requestId` | both | Transport correlation only; unique per connection; not durable and never an occurrence identity |
| `kind` | request | Closed set of operation kinds; an unknown kind is a typed refusal |
| `occurrence` | request, for mutations | The durable occurrence identity (see below) |
| `stage` | response | One of the outcome stages in Table 3 |
| `body` | both | Strictly decoded: unknown fields refused, integers beyond 2^53 − 1 carried as decimal strings, bytes as lowercase hex, canonical key order for anything that is digested |

_Table 2. Protocol envelope. Correlation and occurrence identity are separate fields so a retry can never confuse them._

The first exchange is a `hello` in which the host reports its protocol version, its binary identity, the pinned Echo revision and the identity of the generated package it installed. TypeScript refuses to proceed if any of them differs from what the release expects ([ADR section 10](../adr/0001-structural-history-on-echo.md#10-distribution-and-compatibility)); there is no fallback. Stdout carries only protocol frames; diagnostics go to stderr and are subject to the confidentiality rules of [ADR section 6](../adr/0001-structural-history-on-echo.md#6-structural-observation-law).

Limits are finite and declared in `hello`: maximum frame bytes, maximum requests in flight, maximum queued responses and maximum response bytes. When a limit is reached the host refuses with a typed `exhausted` outcome naming the limit; it never drops a frame silently. The values are provisional until P0-C.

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

### Outcome stages

Responses report the stage the operation has reached, using the pinned runtime's actual contract. Table 3 maps the ADR's stages to protocol values.

| ADR stage ([Table 8.1](../adr/0001-structural-history-on-echo.md#82-transport-and-occurrences)) | `stage` value | Meaning to the client |
| --- | --- | --- |
| Receipt of request | `received` | Nothing durable yet; safe to ask status, not to assume failure |
| Durable admission | `admitted` | WAL acknowledged; not a committed effect |
| Settlement | `settled` | The runtime decided the operation |
| Committed effect | `committed` | The effect is part of history |
| Domain publication | `published` | A basis is published (B3; reserved in B1') |
| Refusal, deferral | `refused`, `deferred` | Typed outcomes with a code and the exhausted resource where relevant |
| Indeterminate | `indeterminate` | Unknown; resolved through status or recovery, never guessed |

_Table 3. Outcome stages on the wire. `admitted` and `committed` are distinct values so no surface can mistake a WAL acknowledgement for an effect._

The protocol is small, strict and versioned, and it keeps transport correlation apart from the durable occurrence that recovery depends on.

## Ownership

One registered repository has one history, one WAL owner and one base-worldline writer ([ADR section 4](../adr/0001-structural-history-on-echo.md#4-ownership-and-identity)). This section assigns those roles to processes.

The Graft daemon owns the repository registry, host lifecycle, request routing and context admission. It runs one host process per registered repository, and each registration maps to exactly one storage namespace. A second daemon that finds the repository owned rendezvouses with the existing owner or refuses; it never starts a second host. The registry is durable and handles canonical paths, aliases, linked worktrees, relocation and independent clones as the ADR's section 4.1 requires; independent clones are separate registrations.

The host owns the Echo runtime and the WAL lease for its namespace. The lease is necessary but not sufficient: exclusivity is tested across aliases, concurrent startup, process death, recovery and upgrades, and storage where exclusivity is unproven (including multi-host shared storage) is refused. A lock is never deleted to take ownership. The host enforces the committed-history indexer's exclusive right to mutate the base worldline through its admission boundary; it never trusts a role string the client sends.

Contexts and strands follow D12 and [ADR section 5](../adr/0001-structural-history-on-echo.md#5-strands-retention-and-divergence). A client session carries transport and admission authority; a workspace is a separate identity. A read-only session never allocates a strand. A divergent context obtains a strand lazily, at an exact published fork coordinate, and keeps it across reconnection. Graft imposes no count limit on strands: allocation is refused only on real resource exhaustion, as a typed refusal naming the resource. Until the upstream strand work lands, the host refuses divergent-context allocation with a typed `unsupported` outcome rather than imposing a cap.

Ordinary requests never carry WAL paths, package bytes or executable paths, and the host's local endpoint is restricted to the owning user. The threat model, which treats the process boundary as no sandbox against the same operating-system user, is written down as part of B1'.

The daemon decides which host runs; the host alone touches the WAL; and strands exist only where a context actually diverges.

## Authorship and the build check

The host installs exactly one law package: the Wesley-generated, verified Graft package, through `TrustedRuntimeHost::register_contract_package`, with `native_rule_bootstrap` enabled for that purpose only ([section 8.1](../adr/0001-structural-history-on-echo.md#81-authorship), decided in #306; this is the M03 scope that [RFC 0001](../rfc/0001-structural-history-on-echo.md) marked CRITICAL). Jim's host enables the same feature at Echo `1aac89b8` (`Cargo.toml` line 21).

A build check enforces the scope, because matching constructor names in review does not prove there is no bypass. The check fails the build when host source outside the generated directory:

- constructs or registers a rule, handler or observer;
- calls a `warp-core` API that mutates runtime state other than through the generated package's operations;
- reads worldlines or provenance directly (the route P0-B found in Jim's `contract.rs`, which section 8.3 forbids for Graft);
- or when the generated directory differs from regeneration at the pinned Wesley inputs.

The check runs as an allowlist of `warp-core` symbols the host may import, plus a regeneration diff, so a new upstream API is forbidden until reviewed. Transport, lifecycle and validation plumbing are allowed. The exception, and the check's allowance for it, are removed when Echo installs packages without the feature or Ambyte replaces the package.

The host can run only the law Wesley generated, and the build proves it on every change.

## Conformance suite

One protocol conformance suite, written in TypeScript, drives a transport interface. Two implementations pass it: a fake host in TypeScript and the real native host behind a process transport. The fake exists so the client and adapters can be tested fast and deterministically; it is never authoritative and never ships as a runtime path.

The existing `src/adapters/fake-echo-kernel-transport.ts` models the byte-level kernel seam from an earlier slice, not this protocol. The suite targets the new host protocol, and the old fake is retired once its tests move onto the new one.

Table 4 lists the case groups. Cases that need a real WAL or process death run only against the real host and are marked so; every other case runs against both.

| Group | Covers | Fake | Real |
| --- | --- | --- | --- |
| Framing | Oversized frames, partial lines, invalid UTF-8, non-object JSON, stdout purity | yes | yes |
| Envelope | Version mismatch, unknown kind, unknown field, numeric and byte encoding | yes | yes |
| Limits | In-flight, queue and response limits produce typed `exhausted` | yes | yes |
| Occurrence | Conflicting reuse refused, status of a known occurrence, unknown occurrence | yes | yes |
| Stages | Each Table 3 stage reachable and distinct | yes | yes |
| Compatibility | Binary, Echo pin or package identity mismatch fails closed at `hello` | yes | yes |
| Crash recovery | Kill before and after admission and after commit before response; outcome recovered or `indeterminate` | no | yes |
| Ownership | Concurrent start, alias path, linked worktree, stale lease after death | no | yes |
| Authorization | Client-supplied indexer role ignored; non-indexer base mutation refused | yes | yes |

_Table 4. Conformance groups. The fake and the real host must agree wherever both run; the real-only groups are the ones a fake cannot honestly model._

A conformance case that passes on the fake and fails on the real host is a defect in the fake or the host, never a reason to skip the case.

## What echo#1440 blocks

P0-B found no governed graph-read path at Echo `d1701c13`: installation refuses `graphReads` packages, and a dead-symbol query needs incoming-edge reads that do not exist. ADR section 8.3 forbids the only alternative, an unrestricted host observer labelled as governed. So every operation that reads the structural graph waits on echo#1440, and echo#1440 waits on echo#1439's conditions.

B1' can still land everything else, because none of it reads the graph. Table 5 divides the work.

| Lands without governed reads | Blocked by echo#1440 |
| --- | --- |
| Protocol, framing, limits, `hello` compatibility | Reference-count and dead-symbol queries |
| Generated package registration and the build check | Reading envelopes with real coverage |
| Occurrence identity, status and crash recovery, proved with a generated mutation | `StructuralReadingPort` backed by the host |
| Registry, host lifecycle, WAL lease, threat model | The P0-B re-run that settles the gate |
| Context admission and the read-without-fork rule | — |

_Table 5. Work split by the graph-read blocker. The host skeleton needs only mutations and node-atom reads, which the pinned runtime supports._

The skeleton's read surface is limited to what the installable subset already allows (node-atom reads) and to host status. It returns no structural answer, so no surface can mistake it for a governed graph read. When echo#1440 lands, P0-B is re-run on the new pin, and the read tasks are unblocked.

## Acceptance criteria

B1' is accepted when the evidence in Table 6 exists at one pinned Echo revision, one generated-package identity and one host binary.

| Criterion | Evidence |
| --- | --- |
| Protocol conformance | The suite in Table 4 passes against the fake and the real host |
| Authorship | The build check fails on a seeded hand-written rule, observer and direct worldline read, and passes on the clean tree; regeneration matches |
| Exclusive ownership | Ownership cases pass: two daemons, alias paths, linked worktrees and a killed host never yield two WAL owners; unsupported storage is refused |
| Occurrence recovery | Crash-injection cases recover the original occurrence's outcome or report `indeterminate`; no duplicate effect after replay |
| Authorization | A client cannot mutate the base worldline by claiming the indexer role |
| Fail-closed compatibility | A mismatched binary, pin or package is refused at `hello` with no fallback |
| Context isolation | A read-only session allocates no strand; strand allocation is refused with a typed outcome, never capped by count |
| Governed reads | Blocked: P0-B re-run passes on a pin that includes echo#1440 |

_Table 6. Acceptance evidence for B1'. The last row keeps the gate open until governed reads exist, even when every other row passes._

## Playback questions

These questions check the design with a maintainer and with an agent before it is finalized.

1. A host dies after WAL admission but before replying. What does the client see on reconnect, and what does it do?
2. Two terminals start the daemon on the same repository through a symlinked path. Which one owns the host, and what does the other report?
3. Where does the build check fail if someone adds an observer that walks `runtime.worldlines()`?
4. A read-only agent session connects. Does it cost a strand?
5. Strand allocation hits real memory exhaustion. What does the agent receive, and what happens to existing strands?
6. A release ships a host built against a different Echo pin. At what point does Graft refuse, and is there any fallback?
7. Which parts of this packet change if P0-C finds fork cost grows with history?

_Answers are recorded in this section when the packet is finalized after P0-C._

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

The tasks below each have one outcome, so Taskalisk can schedule and verify them independently. They are proposals for approval and are **not filed**. Table 7 lists them; "Packet" means this packet merged as a draft.

| Id | Title | Outcome | Prerequisites |
| --- | --- | --- | --- |
| T1 | Specify the Graft Echo host protocol v1 | A JSON Schema and test vectors define the envelope, `hello`, limits, occurrence and stage fields. | Packet |
| T2 | Build the shared host conformance suite on a fake host | The Table 4 cases that a fake can model pass against a TypeScript fake host behind a transport interface. | T1 |
| T3 | Create the native host skeleton | A pinned Rust host binary passes the framing, envelope, limits and compatibility groups of the suite through a process transport. | T2; P0-A reproducible registration on the chosen pin |
| T4 | Register the generated package under the M03 scope | The host installs the Wesley-generated package through `register_contract_package` and reports its identity in `hello`. | T3 |
| T5 | Forbid hand-written rules with a build check | A CI check with a symbol allowlist and regeneration diff fails on seeded rule, observer and direct-read violations. | T4 |
| T6 | Give each operation a durable occurrence | Occurrence binding, conflicting-reuse refusal and a status operation pass the occurrence and stages groups, proved with a generated mutation. | T4 |
| T7 | Recover occurrences after a host crash | Crash-injection cases recover each outcome or report `indeterminate`, with no duplicate effect after replay. | T6 |
| T8 | Register repositories durably | The daemon's registry maps each repository to one namespace, handling aliases, linked worktrees, relocation and independent clones. | Packet |
| T9 | Run one daemon-owned host per repository | The daemon starts, routes to and stops one host per registration, and a second daemon rendezvouses or refuses. | T3, T8 |
| T10 | Prove WAL lease exclusivity | The ownership group passes, and unsupported storage is refused. | T9 |
| T11 | Write and enforce the host threat model | The threat model is documented, the endpoint is restricted to the owning user, and requests carrying paths or package bytes are refused. | T9 |
| T12 | Enforce the indexer role at host admission | Only the daemon's committed-history indexer path can mutate the base worldline; client-supplied roles are ignored. | T6, T9 |
| T13 | Admit contexts and allocate strands lazily | Read-only sessions allocate no strand, divergent contexts fork lazily at a published coordinate, and exhaustion is a typed refusal with no count limit. | T12; echo#1404, #1406, #1407, #1409; P0-C fork cost |
| T14 | Serve governed structural reads through the host | `StructuralReadingPort` answers reference-count and dead-symbol queries through installed `graphReads` packages with full reading envelopes. | T6; echo#1440; P0-B re-run |

_Table 7. Proposed B1' tasks. T1 to T12 need no graph read; T13 waits on upstream strand work and T14 on echo#1440._

```mermaid
flowchart LR
    P[Packet] --> T1 --> T2 --> T3 --> T4
    T4 --> T5
    T4 --> T6 --> T7
    P --> T8 --> T9
    T3 --> T9
    T9 --> T10
    T9 --> T11
    T6 --> T12
    T9 --> T12
    T12 --> T13
    U1[echo strand work] --> T13
    U2[P0-C] --> T13
    T6 --> T14
    U3[echo#1440 and P0-B re-run] --> T14
```

_Figure 2. Dependencies among the proposed tasks. Two chains, protocol and ownership, run in parallel and meet at the indexer role; upstream blockers enter only at T13 and T14._

Filing these needs separate approval, and their Taskalisk edges are added once the upstream issues and P0-C are linked.

## Open questions resolved in this draft

Writing the packet raised five questions that the inputs answer. Table 8 records each answer and its source so that a reviewer can check it.

| Question | Resolution | Source |
| --- | --- | --- |
| What does "M03 scope" mean? | The RFC's item M03: a narrow `native_rule_bootstrap` exception, limited to installing the generated package | RFC 0001 M03; ADR section 8.1; #306 |
| One runtime per repository, or per namespace? | Both: each registration maps to exactly one namespace and one host | ADR sections 4.1 and 4.2, D7 |
| Is there a strand count limit, as the previous edition reported at 64? | No. Graft imposes none; only typed exhaustion refuses | ADR section 5 and D12 |
| Does the existing fake kernel transport serve as the conformance fake? | No. It models the earlier byte-level seam; a new fake implements this protocol | `src/adapters/fake-echo-kernel-transport.ts` |
| Can B1' land before echo#1440? | Partly: T1 to T12 land; the gate stays open until T14 | P0-B findings on #307; ADR section 8.3 |

_Table 8. Resolved questions. Each answer cites the decision it rests on rather than a new choice._

The remaining open question is P0-C: its measurements set the protocol limits and decide whether T13's fork model holds, and the packet is finalized only after it reports.
