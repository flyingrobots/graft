---
title: "ADR 0001: Structural history on Echo"
subtitle: "One authoritative repository history; explicitly scoped observations and isolated divergence"
summary: "Adopt a pinned Graft-owned Echo host, establish structural observation and publication laws, and migrate from git-warp through verified authority transitions."
type: decision
audience: Graft maintainers and contributors implementing ROADMAP Track B
visibility: public
status: accepted
authors: [James Ross, Claude Opus 5.5]
created: 2026-12-04T20:30:01-08:00
updated: 2026-12-05T08:30:00-08:00
ratified: 2026-12-05
ratified_revision: ADR 0001 editor's edition, as amended by flyingrobots/graft#325
related: [../rfc/0001-structural-history-on-echo.md, ../../ROADMAP.md, ../BEARING.md, ../../schemas/graft-structural-history.graphql]
---

# ADR 0001: Structural history on Echo

Graft MUST migrate its structural history from git-warp to Echo through a pinned native Rust host, `graft-echo-host`, that installs a Wesley-generated contract-host package. This record is the editor's edition of ADR 0001, written on 2026-12-04 to replace the previous edition (commit `c417daf8` on branch `docs/rfc-echo-substrate`). It was ratified on 2026-12-05; the front matter records the ratification date and the ratified revision.

## Contents

- [Executive summary](#executive-summary)
- [1. Decision and authority](#1-decision-and-authority)
- [2. Context and evidence](#2-context-and-evidence)
- [3. Binding decisions](#3-binding-decisions)
- [4. Ownership and identity](#4-ownership-and-identity)
- [5. Strands, retention and divergence](#5-strands-retention-and-divergence)
- [6. Structural observation law](#6-structural-observation-law)
- [7. Construction, coverage and publication](#7-construction-coverage-and-publication)
- [8. Host contract and governed reads](#8-host-contract-and-governed-reads)
- [9. Migration, authority and rollback](#9-migration-authority-and-rollback)
- [10. Distribution and compatibility](#10-distribution-and-compatibility)
- [11. Verification and gate settlement](#11-verification-and-gate-settlement)
- [12. Open upstream dependencies](#12-open-upstream-dependencies)
- [13. SHOULD, MAY and MUST NOT](#13-should-may-and-must-not)
- [14. Consequences and non-goals](#14-consequences-and-non-goals)
- [15. Immediate work](#15-immediate-work)
- [Appendix A: glossary](#appendix-a-glossary)

Every section opens with its point and closes with its conclusion, and tables and figures are numbered by section.

## Executive summary

Graft adopts option C of [RFC 0001](../rfc/0001-structural-history-on-echo.md): move structural history to Echo now, through a Graft-owned host, without waiting for Ambyte. Fourteen binding decisions govern the work, and six of them (D4, D6, D7, D10, D12 and D13) protect history and authority. Implementation proceeds through evidence gates, and no production cutover happens until its gate's evidence is verified. The first product milestone is a real, recoverable, receipt-backed structural reading on Echo at an identified published basis with truthful, query-specific coverage.

The three sentences that govern every later section are these: **Graft owns the meaning of structural observations. Echo owns the admissibility, execution and durable causal accounting of supported transitions. Git supplies source history, not structural truth.**

## 1. Decision and authority

This section states the decision and how this record relates to the RFC and to Echo's own rules. Graft adopts option C of RFC 0001 and begins feasibility work now; production authority stays gated by this ADR.

RFC 0001 preserves the rationale and historical evidence. Where Graft documents conflict on this decision, this ADR governs. Echo's own invariants, supported interfaces and authorship policy remain binding upstream constraints, and this ADR cannot authorize exceptions to them; conflicts MUST be resolved explicitly before affected work proceeds. Changes to the laws in this record require an explicit ADR amendment, not a local workaround. Table 1.1 defines the strength of each requirement word.

| Word | Meaning |
| --- | --- |
| MUST, MUST NOT | Mandatory |
| SHOULD | Expected; an exception needs documented evidence |
| MAY | Optional and never a prerequisite |

_Table 1.1. Requirement words. A failed gate blocks dependent work, not unrelated investigation._

This record was ratified on 2026-12-05 by the coordinator, acting under the maintainer's explicit delegation of decisions; it is not a personal signature by the maintainer. The same date's amendments are the removal of any strand limit (section 5), the correction of what a dead-symbol reading can claim (section 7) and the decision of P0-A (section 8.1).

This record governs Graft's side of the migration, and Echo's rules govern everything this record cannot change.

## 2. Context and evidence

Graft's dependency on git-warp is contained, and Jim has shown that the Echo corridor works, but Jim has not shown that it carries Graft's workload. Table 2.1 summarizes the starting facts.

| Fact | Source |
| --- | --- |
| 21 Graft files import git-warp directly, 18 of them under `src/warp/`, and nine MCP tools depend on it | RFC 0001 |
| Graft has a structural-history GraphQL schema and a reading port, but its earlier invented kernel protocol was tested only against a fake, never against an Echo runtime | RFC 0001 |
| Jim runs a Wesley contract-host corridor through a pinned native Rust process, with EINT admission, ticks, receipts and WAL recovery for text edits | Jim's README and host source |
| Jim's corridor does not establish graph-query feasibility, bulk-write capacity, strand scalability, repository-level publication or npm distribution for Graft | RFC 0001 |

_Table 2.1. Starting facts. Each gap in the last row becomes a gate in section 11._

The previous edition of this ADR cited Echo `1aac89b8`, `docs/invariants/STRAND-CONTRACT.md`, `docs/topics/StrandsAndBraids.md`, `docs/topics/WAL.md`, `crates/warp-core/src/causal_wal.rs:9043-9058` and `crates/warp-core/src/trusted_runtime_host.rs:1946`. These are starting evidence references, not independently reverified capabilities. Relevant claims MUST be reproduced against the pin actually chosen. A newer pin requires the same conformance evidence; sharing Jim's pin is preferred, not mandatory.

The evidence so far justifies starting, and every capability it does not prove is assigned to a gate.

## 3. Binding decisions

Fourteen decisions bind the implementation. Table 3.1 states them.

| Id | Decision |
| --- | --- |
| D1 | Use a transitional Wesley-generated package, subject to upstream authorship approval; retire it when Ambyte demonstrates equivalent semantics, admissibility, effects, receipts and recovery |
| D2 | BEARING slices 8 and 9 may proceed concurrently without weakening retained workspace observation or bypassing dependencies |
| D3 | Distribute verified native binaries through platform-specific npm packages bound to one release identity |
| D4 | Reconstruct only demonstrably reproducible committed observations; preserve non-reconstructable evidence and original provenance |
| D5 | Separate the host deployment artifact, not domain ownership; defer unrelated package restructuring |
| D6 | Construct bases durably, then publish them atomically through a governed, coverage-verifying transition |
| D7 | Maintain one authoritative logical repository history per registered repository identity, one active WAL owner per storage namespace, and isolated divergence contexts; the committed-history indexer alone admits base-worldline mutations |
| D8 | Treat git-warp parity as differential evidence; independent fixtures establish expected semantics |
| D9 | Distinguish logical, content, occurrence and basis identity; express cross-basis continuity as evidenced or explicitly inferred lineage |
| D10 | Make surface-level authority transitions explicit, coherent and reversible only where evidence can be preserved; never fall back automatically after authoritative cutover |
| D11 | Establish governed graph reads and resource-bounded bulk-write feasibility before production implementation |
| D12 | Allocate strands lazily per divergent context, not per client connection; retention and execution lifecycle are separate |
| D13 | Prevent implicit strand settlement, promotion or rebasing; each requires an explicit supported law and evidence |
| D14 | Derive gate readiness, migration completion and retirement eligibility from verified evidence, not issue status or elapsed time |

_Table 3.1. Binding decisions. D12 refines RFC 0001's "one strand per client": a client that only reads needs no strand._

D4, D6, D7, D10, D12 and D13 protect history and authority, and MUST NOT be weakened for implementation convenience.

## 4. Ownership and identity

This section fixes what identifies a repository, a workspace and a session, and who owns the history. Without these definitions, two processes could each believe they own one repository's history, or one client could silently gain a second identity.

### 4.1 Repository, workspace and session

A repository registration identifies a logical source repository and its authoritative storage namespace. A path, remote URL, branch name, process ID or client connection alone MUST NOT be used as repository identity. The design packet MUST define stable registration, canonical path handling, alias detection, linked worktree association, relocation, cloning, explicit import and namespace collision behaviour. Independent clones are not silently unified. Repository registration and storage mapping MUST be durable. A repository MAY contain several worktrees, branches, source bases and observation profiles without creating more than one authoritative history.

A workspace identifies a distinct observation or collaboration context. A client session identifies transport and admission authority, not historical identity, and workspace and client identities MUST be distinct. A read-only session MUST NOT allocate a strand merely to read. A divergent context obtains a strand lazily, at an exact published fork coordinate, if the supported runtime requires one. Explicitly shared contexts MAY have several authorized clients; independent contexts MUST remain isolated. Client reconnection MUST NOT silently create a new context or change its fork coordinate.

### 4.2 One owner

Graft's daemon coordinates the repository registry, host lifecycle, request routing and context admission, and the native host owns the runtime and the WAL lease for its namespace. Table 4.1 assigns each responsibility.

| Party | Owns | Must not |
| --- | --- | --- |
| Daemon | Repository registry, host lifecycle, request routing, context admission | Become a second history authority; run beside another daemon instance that owns the same repository (it rendezvouses with the existing owner or refuses safely) |
| Native host | The runtime and the WAL lease for its namespace; enforcement of the indexer's role through its supported admission boundary | Trust a client-supplied role string |
| Committed-history indexer | All base-worldline mutations derived from committed history | — |
| Client | Requests within its own context | Open or mutate the WAL directly |
| Strand | Its own appended divergence | Mutate its parent |

_Table 4.1. Ownership. The indexer's exclusive role is enforced by the host, not asserted by the caller._

The WAL lease is necessary but not sufficient. Exclusivity MUST be established across aliases, concurrent startup, recovery, upgrades, process death and supported filesystem semantics. A lock MUST NOT be deleted to manufacture ownership. Storage configurations where exclusivity is unproven are rejected, including multi-host shared storage unless explicitly qualified. PID files, timeouts and Git-ref claims alone do not prove filesystem writer exclusion. A read-only replica or migration copy MUST NOT become an independent writable authority for the same registration without an explicit fenced transfer. Backup and restore MUST preserve the authority boundary.

The daemon and host process boundary is not a sandbox against the same operating-system user. The threat model MUST be documented; local endpoint access and filesystem permissions MUST be restricted; context ownership MUST be validated; and ordinary client requests MUST NOT supply WAL paths, operation packages or executable paths.

One registered repository has one history, one WAL owner and one base-worldline writer, and every other party acts through them.

## 5. Strands, retention and divergence

A strand is a runtime execution construct forked from an exact immutable coordinate. It is not a client, a Git branch, a worktree or a retention guarantee. This section sets how Graft uses strands, how long divergent contexts live, and what may never happen to them implicitly.

Git commits form a directed acyclic graph, and a linear Echo indexing order MUST NOT be presented as Git parentage. Graft records exact Git parent identities, including merges, and maps source bases to runtime coordinates without requiring one strand per Git branch or commit.

Every divergent context MUST record its identity, owner or authorized collaborators, fork coordinate, observation profile, lifecycle and retention class, and these values are pinned for in-flight operations. Table 5.1 lists the lifecycle states a context MUST distinguish; any additional state needs defined transitions.

| State | Meaning |
| --- | --- |
| Unopened | Registered but not yet forked |
| Active | Accepting operations |
| Quiescent | No operations in flight |
| Closed | No new operations; evidence retained according to its retention class |
| Unavailable or recovering | Not currently serving; recovery in progress or blocked |

_Table 5.1. Context lifecycle states. Closing a connection is not authorization to delete observations._

Ephemeral execution state MAY be reclaimed only after outstanding operations and retention obligations are resolved. Durable evidence MUST survive independently of client lifetime. If Echo cannot retain a required strand across a restart, Graft MUST use an approved durable observation representation or block that capability; it MUST NOT imply retention by keeping an in-memory handle.

At Echo `1aac89b8`, the previous edition reported that forks copy history, that retained forks are limited to 64, that retained forks cannot be settled, and that the strand contract's INV-S3 is ambiguous against recovery. These are capability questions, not permissions. Fork cost MUST be measured. Graft imposes no numeric limit on strands and requires none from Echo: a strand is refused only on real resource exhaustion, and the refusal is a typed outcome that names the exhausted resource. A numeric cap kept to protect recovery cost is not acceptable, because that cost must be removed upstream, not rationed. A live or retained context is never silently evicted, recycled, merged, truncated or reused. Retirement stays explicit and durable and follows Echo's retirement contract (flyingrobots/echo#854, revision 3, approved 2026-12-05), without that contract's count clause for strands; there is no implicit eviction. Retirement requires terminal operation outcomes, absence of required live references, a verified retention disposition and a supported retirement mechanism. If a resource is exhausted, Graft returns the typed refusal and never resets the history to evade it. The upstream work is flyingrobots/echo#1404, #1406, #1407 and #1409, with #1412 and #1418 as prerequisites.

A base-worldline advance MUST NOT move an existing strand's fork coordinate. An explicitly requested rebase creates a new context, or a supported successor coordinate, with recorded lineage and revalidated observations. No automatic merge, rebase, promotion or settlement is permitted. Importing a workspace observation into committed history requires a separately authorized generated transition with source evidence, an expected target basis, and conflict and coverage validation. A Git commit is observed through the indexer, never manufactured by promoting an agent strand. Runtime settlement and application-level publication are distinct. Any future braid or strand settlement must use a supported Echo capability and an explicit Graft law, and until then it is unavailable.

Strands isolate divergence without a count limit, and only explicit, evidenced acts may create, retain, retire or join them.

## 6. Structural observation law

A Git source point is not an observation. This section defines what a structural basis binds, which identities stay separate, and what every observation must record.

A structural basis binds a repository identity, an exact source point (a commit and tree, or a retained workspace observation), an observation profile, a policy scope, a structural manifest and the corresponding published runtime coordinate. An unpinned read MUST resolve once to a concrete basis and disclose it; it MUST NOT drift between coordinates within a request. Several observations of the same commit under different profiles may coexist. Table 6.1 lists the identities that stay separate.

| Identity | Meaning |
| --- | --- |
| Logical | A code entity within a defined identity domain |
| Content | A canonical immutable structural value or source bytes, with domain separation |
| Occurrence | A particular observation or intent submission, bound to its canonical input |
| Basis | A particular observed structural world and scope |
| Lineage | Evidence of relationships or continuity between entities or bases; not identity by itself |

_Table 6.1. Identity domains. Content equality does not imply logical identity, and content inequality does not imply discontinuity._

Identical symbols in different locations are distinguished, and ambiguous rename, move, split and merge lineage is represented honestly. Canonical encoding, ordering, hash domains and versioning MUST be specified and tested. Immutable extraction results are stored separately from context-dependent relation resolution where feasible. Deduplication MUST NOT collapse distinct occurrences, bypass policy or erase provenance.

Every observation MUST bind the actual observed bytes or their verified content identity, its source location and source basis, its parser, grammar, extractor and resolver artifacts and configuration, its schema identity, its observation policy and its occurrence. Where external resolver inputs influence results, they are identified or the limitation is declared. A worktree observation MUST bind the bytes actually read and MUST NOT claim a coherent snapshot if consistency was not established; source mutation during capture requires a retry, an explicitly partial observation, or refusal. Confidential-file rules apply before prohibited data enters parsing outputs, persistent storage, logs, diagnostics, evidence bundles, caches or migration artifacts, and privacy-driven omissions MUST be represented without disclosing prohibited details.

An observation is a bounded, profiled act of reading bytes, and it carries everything needed to say how it was made.

## 7. Construction, coverage and publication

Construction of a basis is separate from its publication, and coverage is specific to each query. This section states the publication protocol and what a negative claim requires. Operation names are conceptual; the generated contract sets their final identities. The protocol has five steps:

1. Begin a construction occurrence bound to the intended source, profile, scope and manifest.
2. Admit deterministic, bounded batches of parser facts and file versions, recording outcomes and resume checkpoints.
3. Resolve relations against explicitly identified inputs, recording failures, exclusions, unresolved relations and coverage.
4. Verify the manifest and required coverage through an admitted publication transition.
5. Atomically expose the immutable published basis and any applicable head update, with a publication witness.

Construction may span many ticks, and partial writes MUST NOT become a complete published basis. Completion MUST be established from the expected input manifest and verified processing outcomes, not from counts the client asserts. Concurrent or stale publication attempts MUST compare their expected construction identity and target head, or explicitly publish a separate historical basis without overwriting a newer head. Repeated publication of the same occurrence is idempotent. Cancellation and recovery MUST leave a distinguishable resumable or terminal construction state. Ordinary reads target published bases; explicit diagnostics may inspect incomplete constructions but MUST label them as such.

Coverage is query-specific: a complete manifest within an excluded scope is not universal coverage. Publication MUST record coverage of files, language support, parse success, relation resolution, policy exclusions and other relevant observation domains. A negative claim requires adequate closure for its predicate, not merely a published basis; dynamic dispatch, reflection, generated code, external callers, unresolved imports and excluded files can prevent a definitive conclusion. In Graft a dead symbol is one that was removed and never re-added, not one without references. A `dead-symbols` reading can claim only that removal was observed between indexed boundaries, bounded by `lastObservedPresentAt` and `firstObservedAbsentAt`; it says nothing about when between them the removal happened, and implies no safe deletion. A reference-count or reachability reading is a separate claim: it MUST NOT be made without adequate closure for its predicate, and "no observed references within declared scope" MUST be distinguished from proven unreachability. Partial or exhausted results MUST NOT be presented as empty complete results.

A published basis is complete only for what its coverage records, and every negative answer says how far that coverage reaches.

## 8. Host contract and governed reads

This section fixes the boundary between Graft's TypeScript and the native host, the rules for authorship and transport, and what a governed read must show. Parsing, extraction, policy, CLI, MCP, API and rendering stay in TypeScript; runtime admission and recovery stay in the native host. `StructuralReadingPort` is preserved and evolved explicitly where necessary. The invented kernel protocol is replaced by a versioned host contract, a fake is never made authoritative, and Echo MUST remain application-blind.

### 8.1 Authorship

Graft uses Wesley-generated codecs, package identities and operation laws, and checks regeneration against pinned inputs and checked-in output. `native_rule_bootstrap` is decided yes, with this section's scope (flyingrobots/graft#306, closed), and MAY be enabled only for installing the generated package, presently proposed through `TrustedRuntimeHost::register_contract_package`. That capability is restricted to generated, verified artifacts, and the restriction is enforced by build and architecture checks and by review; matching constructor names alone does not prove there is no bypass. No handwritten native rule, handler, observer, arbitrary graph walker or direct state mutation may stand in for governed application semantics, although ordinary transport, lifecycle and validation plumbing is permitted. The exception is removed when the supported installation path no longer needs it. Ambyte adoption requires conformance on admissibility, effects, terminal outcomes, receipts, replay and recovery; incompatible identities are versioned, and old decoding and replay support is retained where required.

### 8.2 Transport and occurrences

TypeScript and the native host exchange framed JSON Lines with a protocol version, request correlation, strict decoding, finite frame, queue, concurrency and response limits, explicit numeric and canonical encoding rules, backpressure, and stdout reserved for the protocol. Daemon IPC may use a separately specified local transport. Transport correlation IDs are not durable operation occurrence IDs. Each occurrence is bound to its repository, context, operation identity, expected basis where applicable, and canonical input digest, and conflicting reuse is rejected. A timeout, disconnect or lost response does not prove non-execution: the original occurrence is resolved through recovery or a supported status operation before any resubmission, and a new occurrence is never invented to retry an ambiguous one.

Table 8.1 lists the outcome stages Graft MUST distinguish, using the actual pinned runtime contract.

| Stage | Note |
| --- | --- |
| Receipt of request | The host has the request; nothing is durable yet |
| Durable admission | A WAL acknowledgement; not a committed effect |
| Settlement | The runtime has decided the operation |
| Committed effect | The operation's effect is part of history |
| Domain publication | A basis has been published |
| Refusal, deferral | Typed outcomes, not failures |
| Indeterminate | The outcome is unknown and must be resolved, never guessed |

_Table 8.1. Outcome stages. A receipt digest alone does not prove a query's correctness or coverage; evidence identifies the verified artifact or durable record and the claim it supports._

### 8.3 Governed reads and reading envelopes

Graph reads MUST use a supported governed path at the pinned runtime coordinate. P0-B MUST establish authorization, deterministic traversal and order, scope, resource accounting and typed exhaustion. Graft MUST NOT claim that Ambyte's bounded-read package provides a graph semantic bound when its contract forbids one, and it respects Echo's graph-read installation and execution restrictions, including the unresolved upstream graph-read ruling in echo#1097. Traversal is never smuggled into an unrestricted host observer, and a host-computed result is never labelled as governed. If no legal path exists, the capability is filed upstream and dependent gates are blocked. Pagination, if used, MUST bind its continuation to the same basis, query and profile, with explicit completeness and deterministic ordering.

A reading envelope MUST convey the requested and resolved basis, query identity, observation profile, coverage, completeness or exhaustion, execution substrate, observation origin, migration provenance and available evidence references, as separate dimensions. `echo-native` denotes the execution substrate, not a contemporaneous observation, and imported and reconstructed facts keep their own provenance. Unavailable, refused, incomplete and indeterminate outcomes are reported distinctly.

The host runs only generated, approved law, every operation keeps one durable identity across failures, and every read says exactly what it answered.

## 9. Migration, authority and rollback

Migration preserves evidence, comparison is semantic, and authority changes only through explicit, fenced transitions. This section states the rules for each.

### 9.1 Evidence preservation

Every legacy sidecar writer, observation type, retained worldline and evidence dependency MUST be inventoried before data is classified. Reconstructability is proved against original inputs and observation profiles, not merely the continued existence of Git commits; a new parser or resolver run is a new reconstructed observation, not an original historical fact. Original evidence that cannot be faithfully reconstructed is retained or imported. Imported evidence MUST identify its source artifact, original identities, mapping, origin and any verification limits, and Echo receipts are never manufactured for past legacy events; Echo import receipts attest to import operations only. Local history that cannot be derived from Git is preserved. A durable migration manifest records inventory, mapping, checksums, coverage, exceptions and disposition. Unique evidence is never discarded because its format is inconvenient.

### 9.2 Comparison

Shadow indexing SHOULD consume the same captured extraction stream where possible, and independently specified fixture expectations MUST establish correctness. Comparisons use equivalent source bases, profiles, scopes, query semantics and coverage. Discrepancies are recorded and adjudicated, and known legacy bugs do not become the specification. Normalized semantics are compared, not necessarily byte-identical, substrate-specific evidence envelopes.

### 9.3 Authority

Authority is a durable policy per repository and surface (or per inseparable consistency group), never an accidental environment-variable fallback. Each transition records its authority epoch, qualified basis and profile, migration evidence and authorization. A request MUST pin its authority epoch, and a multi-surface operation MUST use compatible bases and authority or refuse. Table 9.1 defines the states.

| State | Rules |
| --- | --- |
| LEGACY | git-warp authoritative; Echo may be absent |
| SHADOW | Legacy authoritative; equivalent Echo observations and readings compared without being served as authoritative |
| QUALIFIED | Explicit opt-in Echo use for a qualified scope; authority and provenance disclosed; legacy remains available within the stated migration policy |
| ECHO_AUTHORITATIVE | Echo owns the surface; failures are typed and never trigger automatic legacy substitution |
| RETIRED | Legacy implementation removed after all retirement gates; retained evidence stays accessible under its retention contract |

_Table 9.1. Authority states per repository and surface. Transitions between them are explicit and recorded._

Pre-cutover fallback MAY occur only under explicit policy and verified equivalence of requested basis, profile, scope, coverage and semantics. It MUST be disclosed, and it MUST NOT mask a refusal, exhaustion or integrity failure as a successful equivalent answer. Cutover MUST establish a consistent migration checkpoint, resolve or fence in-flight work, and atomically advance the authority epoch. Explicit rollback MUST establish target compatibility, preserve all newer evidence and fence outstanding authority; if the legacy store cannot represent later observations, rollback is unavailable until an approved preservation or reconciliation path exists. Service is restored without silently reversing historical truth. Verified backups exist, and recovery and rollback are tested before authoritative promotion. Retirement is not automatically reversible and requires explicit approval and evidence.

Authority moves forward or back only by recorded, fenced acts, and no act erases evidence the other store cannot hold.

## 10. Distribution and compatibility

Graft ships its host as verified native binaries and never runs an executable it has not verified. This section states the packaging, release identity and compatibility rules.

Graft ships the TypeScript main npm package with exact-version, platform-specific optional native packages. The initial targets intended in RFC 0001 are darwin arm64 and x64, linux arm64 and x64 with GNU libc, and win32 x64. Platform support and libc policy are confirmed explicitly, and unsupported targets and omitted optional dependencies are diagnosed. Before cutover, legacy-only installation stays usable where supported. Removing platform support requires explicit product approval, not an accidentally absent binary.

The release manifest MUST bind the main version, host protocol, executable digest, target triple, Echo pin, schema and package fingerprints and supported storage formats, with a trusted release provenance mechanism. Table 10.1 states the execution rules.

| Rule | Detail |
| --- | --- |
| Verify before executing | Verify the executable against trusted metadata, prevent substitution between check and launch within the stated threat model, and negotiate runtime compatibility before admission |
| No self-attestation | An executable's self-reported identity is not proof of its integrity |
| No discovery | Never search `PATH`, and never download or build binaries at run time |
| Development override | `GRAFT_ECHO_HOST_BIN` is verified against a separately authorized development manifest and reported as development trust; production authority requires the production trust policy |
| No bypass | Schema, protocol and storage compatibility checks always apply |

_Table 10.1. Execution rules for the host binary. They hold for production and development alike, with development trust reported as such._

Platform artifacts are published before the parent's stable tag is promoted. Actual registry artifacts are verified, as are clean installation without Cargo, upgrades, missing, corrupt or mismatched artifacts, and platform-specific executable behaviour. Dependencies and generated inputs are locked, and binary provenance and verification instructions are published. Incompatible storage MUST refuse before mutation; supported migrations MUST be explicit, recoverable and tested; and a downgrade MUST NOT open an incompatible WAL for writing.

A Graft installation runs only a host whose identity it has verified against the release it belongs to.

## 11. Verification and gate settlement

A gate is satisfied only by verified acceptance evidence bound to the relevant source revisions, package identity, runtime pin, configuration and test corpus. A closed issue, a merged pull request, a green unrelated check or elapsed time is not settlement, and changed dependencies invalidate affected evidence unless equivalence is established. Work is filed as METHOD cards with explicit dependencies and evidence predicates, and Taskalisk derives the ready frontier from them. Spikes may run concurrently; a blocked gate prohibits dependent production work, not independent research or preparatory tests. Figure 11.1 shows the minimum dependencies between gates.

```mermaid
flowchart TD
    A[P0-A: generated-package registration] --> H[B1: host and ownership]
    Q[P0-B: governed graph read] --> H
    W[P0-C: bulk and fork feasibility] --> H
    H --> L[B2: lifecycle and distribution]
    PK[Packaging prototype] --> L
    H --> P[B3: publication law]
    P --> I[B3a: resumable indexing]
    O[Independent fixture oracle] --> V[B4: differential verification]
    I --> V
    L --> S[B5a: dead symbols qualified]
    V --> S
    S --> T[B5b: remaining surfaces qualified]
    R[Retained observation design / upstream retention proof] --> U[B6: retained history]
    I --> U
    INV[Legacy writer inventory] --> M[B7: migration verification]
    U --> M
    T --> C[B8: authority cutover]
    M --> C
    L --> C
    C --> E[B9: retirement]
```

_Figure 11.1. Minimum gate dependencies. It is a dependency model, not a prohibition on incremental qualification._

B5b covers every remaining dependent surface: references, review and import diagnostics, blame, log and churn, refactor difficulty, and precision `code_find` and `code_show`. The nine-tool scope and any CLI, API or sidecar consumer are re-inventoried before retirement. B8 MAY execute separately per qualified consistency group once its migration, platform, dependency and rollback evidence is verified; B9 requires all groups. BEARING slice 8 proceeds in parallel, subject to upstream retention proof and its existing requirements, and is not subsumed by the first dead-symbol milestone. Table 11.1 states the evidence each gate requires.

| Gate | Evidence required |
| --- | --- |
| P0-A | Decided yes with the section 8.1 scope (flyingrobots/graft#306); reproducible registration on the chosen pin remains to be shown |
| P0-B | A real generated mutation plus a governed reference count and dead-symbol query at a pinned basis; typed resource exhaustion, coverage and recovery equivalence |
| P0-C | Realistic and adversarial bulk writes, crash recovery, fork cost, typed resource exhaustion and resource measurements; an explicit supported deployment envelope and numeric performance ceilings approved before dependent production design |
| B1 | Protocol conformance, exclusive ownership, occurrence recovery, authorization and fail-closed compatibility |
| B2 | A measured lifecycle choice, a working release prototype, and qualification of supported platform installations |
| B3, B3a | Generated construction and publication laws, immutable coverage, resumable indexing and deterministic batching |
| B4 | Independent fixtures, equivalent-input differential tests and adjudicated mismatches |
| B5a | A recoverable, evidence-bearing dead-symbol answer at an identified published basis with truthful coverage |
| B5b | Each remaining dependent surface passes its own correctness, recovery, coverage and performance tests; cross-surface consistency established |
| B6 | Retained workspace observations survive required lifecycle events; strand and retention semantics approved upstream and tested |
| B7 | A complete writer inventory, a verified migration manifest, reconstruction or import disposition, and independently checked retained evidence |
| B8 | An explicit fenced authority transition; clean distribution, recovery, rollback or preservation, and consistency evidence for the affected scope |
| B9 | Every dependent surface and supported target qualified; no remaining legacy authority or required runtime dependency; retained evidence accessible; backup and restore tested; removal approved |

_Table 11.1. Evidence required per gate. Each row becomes a METHOD card's evidence predicate._

### 11.1 Required verification matrix

Each gate's evidence is drawn from the witnesses in Table 11.2, which together define what the migration must demonstrate.

| Witness | Required outcome |
| --- | --- |
| Generation and registration | Pinned regeneration reproduces the artifacts; only approved generated laws are installed |
| Independent correctness | Fixtures cover additions and removals, duplicate content, rename and move, unresolved references, branch and merge graphs, parser and configuration drift, and policy omissions |
| Governed query | Pinned basis, deterministic results, and bounded resource behaviour with typed exhaustion |
| Publication | Readers cannot see incomplete work as complete; stale, conflicting and repeated publication are handled correctly |
| Crash injection | Before and after admission, during tick and indexing, after commit before response, and before and after publication: the original occurrence's outcome is recovered or honestly indeterminate |
| Replay | Equivalent structural semantics and terminal outcomes after supported recovery; no duplicate effects |
| Ownership | Concurrent startup, aliases, linked worktrees, daemon death and restart, lock contention, upgrade and unsupported shared storage fail safely |
| Context isolation | Reads require no unnecessary fork; shared authorization, independent divergence, pinned fork coordinates and base isolation hold |
| Retention and resource exhaustion | Disconnect, reconnect, restart, reclamation, exhaustion and unresolved settlement cannot erase retained evidence or mutate parents |
| Confidentiality | Excluded material does not leak through the index, WAL, diagnostics, caches, migration or export; scope limitations stay truthful |
| Corruption | A corrupt WAL, manifest or package fails closed; empty replacement history is never initialized silently |
| Migration | Every legacy writer is accounted for; original versus reconstructed provenance and import mapping are verified; non-reconstructable data is preserved |
| Authority | Concurrent cutover, in-flight requests, multi-surface reads, failure and explicit rollback preserve authority and history |
| Distribution | Actual npm clean installation and upgrade on every supported target; corrupt, mismatched and missing binaries and override behaviour verified |
| Ambyte transition | Equivalent operation and recovery semantics, explicit identity and version migration, and old evidence remains readable |

_Table 11.2. Required verification matrix. Each witness is a named test or suite in the gate's evidence._

### 11.2 Performance contract

Performance is a gate like correctness, measured on pinned equivalent workloads against git-warp where meaningful. Table 11.3 lists what is benchmarked and what is measured.

| Aspect | Coverage |
| --- | --- |
| Workloads | Small, medium and large repositories; deep and nonlinear histories; high-degree symbol hubs; sparse changes; repeated unchanged indexing; large files; unresolved relations; cold and warm startup; concurrent readers; several divergent contexts; fork exhaustion; recovery; historical reads |
| Measurements | Wall time, CPU, peak memory, queue depth, facts per tick, read latency distributions, fork cost, WAL and storage amplification, bytes rewritten, recovery latency and unchanged re-index growth |
| Records | Fixtures, commands, environment, revisions, raw results and variance; extraction cost kept distinct from substrate cost |

_Table 11.3. Performance contract. No arbitrary ceilings are asserted here; quantitative ceilings and resource limits are set from P0 evidence and approved, with workload coverage and regression criteria, before qualification._

Unbounded duplication, unbounded queues or silent resource exhaustion are failures regardless of averages. Re-indexing unchanged input must not accumulate unbounded equivalent facts, though distinct audit occurrences may be retained according to policy.

No gate is passed by assertion: each one names its evidence, and the evidence names its revisions.

## 12. Open upstream dependencies

Several capabilities this ADR depends on are not established by it. Table 12.1 lists them with the gate that resolves each.

| Open dependency | Resolved by |
| --- | --- |
| Reproducible registration of the generated package under the decided `native_rule_bootstrap` scope (decided in flyingrobots/graft#306; Echo ADR 0014 remains binding) | P0-A |
| Governed graph reads and their actual resource model, including echo#1097 | P0-B |
| Bulk-write and fork economics and resource use at the chosen pin | P0-C |
| INV-S3 versus retained-fork recovery, retirement and settlement | B6 for retention; D13 for any future settlement |
| Unbounded strands: typed resource-exhaustion refusal and recovery cost that does not grow with strands times history (flyingrobots/echo#1404, #1406, #1407, #1409; prerequisites #1412, #1418) | P0-C and B6 |
| A complete sidecar writer inventory and original-profile reproducibility | B7 |
| Actual platform distribution and performance thresholds | B2 and P0-C |

_Table 12.1. Open upstream dependencies. An unavailable capability is an upstream issue and a dependency, not permission to implement an ungoverned substitute._

If a P0 result falsifies the selected architecture within the required deployment envelope, the finding is recorded and this ADR is amended or superseded explicitly.

## 13. SHOULD, MAY and MUST NOT

The rules in sections 1 to 12 are summarized here by strength, so that a reviewer can check a change against them quickly. Table 13.1 lists the SHOULD rules.

| Id | SHOULD |
| --- | --- |
| S1 | Share captured extraction streams for shadow verification, and use content-addressed reuse where scope and semantics permit |
| S2 | Coordinate pins with Jim while requiring independent product conformance |
| S3 | Provide cooperative cancellation, resumable deterministic batches, machine-readable coverage and authority explanations, and a tested disaster-recovery runbook |
| S4 | Keep migration telemetry local or explicitly authorized; absence of telemetry never proves readiness |
| S5 | Extract shared host infrastructure only after Jim and Graft demonstrate common invariants |

_Table 13.1. SHOULD rules. An exception needs documented evidence._

Table 13.2 lists the optional enhancements, none of which gates any work.

| Id | MAY (COULD; non-gating) |
| --- | --- |
| Y1 | Add a host broker, Merkle manifests, policy-isolated extraction caches, receipt-backed query caches, `graft doctor`, portable evidence export, or a WASM investigation |
| Y2 | Develop structural bisect, time travel, semantic pull-request deltas, architecture assertions, speculative refactoring and Jim integration on explicitly identified bases |
| Y3 | Introduce approved cross-context settlement after Echo supplies a governed mechanism and a separate law establishes authority and evidence preservation |

_Table 13.2. MAY rules. None is a prerequisite for any gate._

Table 13.3 lists the prohibitions.

| Id | MUST NOT |
| --- | --- |
| N1 | Wait for Ambyte solely to preserve an obsolete sequence, or use Wesley as a permanent second authoring model |
| N2 | Introduce Graft vocabulary into Echo, handwrite bypass laws, or conflate generated scaffolding with proven semantics |
| N3 | Equate a client connection with causal identity, reset history to evade resource exhaustion, or silently merge, rebase or promote a strand |
| N4 | Confuse missing evidence with absence, published scope with universal completeness, receipt existence with correctness, or WAL acknowledgement with committed effect |
| N5 | Infer logical identity solely from hashes, reconstruct historical observations without provenance, or discard unique evidence |
| N6 | Automatically switch authoritative substrates, retry ambiguous writes under a new identity, execute unverified binaries, or use issue closure or elapsed time as acceptance |
| N7 | Expand the migration into a general RPC framework, distributed database, monorepo restructuring or unrelated UI rewrite |

_Table 13.3. Prohibitions. Each restates rules from the sections above._

The three tables restate the body's rules by strength; where they differ from the body, the body governs.

## 14. Consequences and non-goals

The decision brings new artifacts, new laws and new costs, and excludes several things on purpose. Table 14.1 states both.

| Kind | Content |
| --- | --- |
| Gains | A native deployment artifact, a daemon-managed repository runtime lifecycle, explicit observation and authority laws, and a stronger obligation to qualify structural claims |
| Costs | Platform distribution, ownership coordination, migration, retention, resource measurement and upstream dependency work; accepted design costs, not proof that the capabilities exist |
| Unchanged | Parsing, policy and user-facing surfaces stay in TypeScript; existing response semantics stay compatible until their migration is explicitly qualified |
| Not authorized | A distributed multi-host write protocol, a shared Jim and Graft WAL, unrestricted graph access, or a general-purpose framework |

_Table 14.1. Consequences and non-goals. The costs are accepted; the capabilities still have to be proved._

Graft accepts a heavier deployment and stricter claims in exchange for a single, governed structural history.

## 15. Immediate work

The decision moves next into the backlog and the first proofs. These steps follow, in order:

1. Create dependency-ordered METHOD cards with evidence predicates.
2. Open the upstream authorship, graph-read and retained-strand questions with Echo.
3. Run P0-B, P0-C and the packaging prototype, subject to applicable upstream constraints, and begin the independent fixture oracle and the sidecar writer inventory in parallel.
4. Prepare the implementation design packet that `AGENTS.md` requires, and finalize the production host design only after the P0 gates settle.
5. Update ROADMAP and BEARING to reference this ADR and to distinguish first-surface qualification from retirement.
6. Record actual ratification metadata, never an invented approval event.

The first product milestone is a real, recoverable, receipt-backed structural reading on Echo at an identified published basis with truthful, query-specific coverage. The migration is complete only when every relevant authority and retirement predicate is independently verified. **No evidence, not done.**

## Appendix A: glossary

This record uses Echo and Graft terms that may be new to a contributor. Table A.1 defines them.

| Term | Meaning |
| --- | --- |
| Echo | The causal runtime that admits operations, runs them in scheduler ticks, records receipts and recovers from a write-ahead log (WAL) |
| Wesley | The GraphQL-based contract language and generator that produces Echo packages |
| Contract-host package | The output of `echo-wesley-gen --contract-host`: codecs, operation identities and generated rules for a host to install |
| Ambyte | The official name of the language that will author application operations for Echo; formerly Edict, published as Amblicit during the rename |
| EINT | Echo's binary intent envelope |
| Worldline | One lane of causal history in Echo; the base worldline holds a repository's committed-history structure |
| Strand | A lane forked from a worldline at an exact coordinate, with its own writer heads; writing to it never changes its parent |
| Divergent context | A workspace whose observations differ from the base worldline and therefore needs a strand |
| Basis | A structural world: a repository identity, source point, observation profile, policy scope, manifest and published coordinate |
| Observation profile | The parser, grammar, extractor, resolver and configuration versions an observation was made under |
| Authority epoch | The recorded version of a surface's authority state that a request pins |
| Sidecar | The bare Git repository where Graft stores its git-warp graph today |

_Table A.1. Glossary. RFC 0001's glossary is the fuller reference for terms not listed here._

These terms follow RFC 0001 and Echo's documentation, which take precedence where they define a term more precisely.
