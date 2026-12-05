---
title: "ADR 0001: Structural history on Echo"
subtitle: "One authoritative repository history; explicitly scoped observations and isolated divergence"
summary: "Adopt a pinned Graft-owned Echo host, establish structural observation and publication laws, and migrate from git-warp through verified authority transitions."
type: decision
audience: Graft maintainers and contributors implementing ROADMAP Track B
visibility: public
status: proposed-for-ratification
authors: [James Ross, Claude Opus 5.5]
related: [../rfc/0001-structural-history-on-echo.md, ../../ROADMAP.md, ../BEARING.md, ../../schemas/graft-structural-history.graphql]
---

# ADR 0001: Structural history on Echo

## 1. Decision and authority

Graft MUST migrate its structural history from git-warp to Echo through a pinned native Rust host, `graft-echo-host`, installing a Wesley-generated contract-host package. Adopt option C of RFC 0001. Begin feasibility work now; do not wait for Ambyte. Production authority remains gated by this ADR.

This Editor's Edition is the proposed replacement for the supplied accepted ADR. Ratification establishes this document as the normative record; it does not imply that new amendments have already been approved. Record the actual approval date and revision upon ratification. RFC 0001 preserves the rationale and historical evidence; where Graft documents conflict on this decision, this ADR governs. Echo's own invariants, supported interfaces and authorship policy remain binding upstream constraints; this ADR cannot authorize exceptions to them. Conflicts MUST be resolved explicitly before affected work proceeds. MUST and MUST NOT are mandatory; SHOULD permits a documented, evidence-backed exception; MAY is optional and not a prerequisite. A failed gate blocks dependent work, not unrelated investigation. Changes to these laws require an explicit ADR amendment, not a local workaround.

**Graft owns the meaning of structural observations. Echo owns the admissibility, execution and durable causal accounting of supported transitions. Git supplies source history, not structural truth.**

## 2. Context and evidence

The original RFC reports that 21 Graft files directly import git-warp, 18 under `src/warp/`, and nine MCP tools depend on it. Graft has an existing structural-history GraphQL schema and reading port, but its earlier invented kernel protocol was tested against a fake rather than an implementing Echo runtime. Jim demonstrates a Wesley contract-host corridor through a pinned native Rust process, EINT admission, ticks, receipts and WAL recovery for text edits. It does not establish graph-query feasibility, bulk-write capacity, strand scalability, repository-level publication or npm distribution for Graft.

The supplied ADR cites Echo `1aac89b8`, `docs/invariants/STRAND-CONTRACT.md`, `docs/topics/StrandsAndBraids.md`, `docs/topics/WAL.md`, `crates/warp-core/src/causal_wal.rs:9043-9058`, and `crates/warp-core/src/trusted_runtime_host.rs:1945`. These are starting evidence references, not independently reverified capabilities. Reproduce relevant claims against the actual chosen pin. A newer pin requires the same conformance evidence; sharing Jim's pin is preferred, not mandatory.

## 3. Binding decisions

| ID | Decision |
| --- | --- |
| D1 | Use a transitional Wesley-generated package subject to upstream authorship approval; retire it when Ambyte demonstrates equivalent semantics, admissibility, effects, receipts and recovery. |
| D2 | BEARING slices 8 and 9 may proceed concurrently without weakening retained workspace observation or bypassing dependencies. |
| D3 | Distribute verified native binaries through platform-specific npm packages bound to one release identity. |
| D4 | Reconstruct only demonstrably reproducible committed observations; preserve non-reconstructable evidence and original provenance. |
| D5 | Separate the host deployment artifact, not domain ownership; defer unrelated package restructuring. |
| D6 | Construct bases durably, then publish them atomically through a governed coverage-verifying transition. |
| D7 | Maintain one authoritative logical repository history per registered repository identity, one active WAL owner per storage namespace, and isolated divergence contexts; the committed-history indexer alone admits base-worldline mutations. |
| D8 | Treat git-warp parity as differential evidence; independent fixtures establish expected semantics. |
| D9 | Distinguish logical, content, occurrence and basis identity; express cross-basis continuity as evidenced or explicitly inferred lineage. |
| D10 | Make surface-level authority transitions explicit, coherent and reversible only where evidence can be preserved; never fall back automatically after authoritative cutover. |
| D11 | Establish governed graph reads and resource-bounded bulk-write feasibility before production implementation. |
| D12 | Allocate strands lazily per divergent context, not per client connection; retention and execution lifecycle are separate. |
| D13 | Prevent implicit strand settlement, promotion or rebasing; each requires an explicit supported law and evidence. |
| D14 | Derive gate readiness, migration completion and retirement eligibility from verified evidence, not issue status or elapsed time. |

D4, D6, D7, D10, D12 and D13 protect history and authority and MUST NOT be weakened by implementation convenience.

## 4. Ownership and identity

### 4.1 Repository, workspace and session

A repository registration identifies a logical source repository and its authoritative storage namespace. A path, remote URL, branch name, process ID or client connection alone MUST NOT be used as repository identity. The design packet MUST define stable registration, canonical path handling, alias detection, linked worktree association, relocation, cloning, explicit import and namespace collision behavior. Independent clones are not silently unified. Repository registration and storage mapping MUST be durable. A repository MAY contain multiple worktrees, branches, source bases and observation profiles without creating multiple authoritative histories.

A workspace identifies a distinct observation or collaboration context. A client session identifies transport and admission authority, not historical identity. Workspace and client identities MUST be distinct. A read-only session MUST NOT allocate a strand merely to read. A divergent context obtains a strand lazily, at an exact published fork coordinate, if the supported runtime requires one. Explicitly shared contexts MAY have multiple authorized clients; independent contexts MUST remain isolated. Client reconnect MUST NOT silently create a new context or change its fork coordinate.

### 4.2 One owner

Graft's daemon coordinates the repository registry, host lifecycle, request routing and context admission. The native host owns the runtime and WAL lease for its namespace. The daemon MUST NOT become a second history authority. Multiple daemon instances MUST either rendezvous with the existing owner or refuse safely. The indexer is the sole authorized logical producer of committed-history base-worldline mutations; the host MUST enforce that role through its supported admission boundary rather than trusting a client-supplied role string. Clients MUST NOT open or mutate the WAL directly. A strand MUST NOT mutate its parent.

The WAL lease is necessary but not sufficient: establish exclusivity across aliases, concurrent startup, recovery, upgrades, process death and supported filesystem semantics. Never delete a lock to manufacture ownership. Reject storage configurations where exclusivity is unproven, including multi-host shared storage unless explicitly qualified. PID files, timeouts and Git-ref claims alone do not prove filesystem writer exclusion. A read-only replica or migration copy MUST NOT become an independent writable authority for the same registration without explicit fenced transfer. Backup and restore MUST preserve the authority boundary.

The daemon/host process boundary is not a sandbox against the same OS user. Document the threat model, restrict local endpoint access and filesystem permissions, validate context ownership and do not accept arbitrary WAL paths, operation packages or executable paths from ordinary client requests.

## 5. Strands, retention and divergence

A strand is a runtime execution construct forked from an exact immutable coordinate. It is not a client, a Git branch, a worktree, or a retention guarantee. Git commits form a DAG; a linear Echo indexing order MUST NOT be misrepresented as Git parentage. Record exact Git parent identities, including merges, and map source bases to runtime coordinates without requiring one strand per Git branch or commit.

Every divergent context MUST record its identity, owner or authorized collaborators, fork coordinate, observation profile, lifecycle, and retention class. Pin these values for in-flight operations. Explicit lifecycle states MUST distinguish unopened, active, quiescent, closed and unavailable/recovering contexts; any additional states must have defined transitions. Closing a connection is not authorization to delete observations. Ephemeral execution state MAY be reclaimed only after outstanding operations and retention obligations are resolved. Durable evidence MUST survive independently of client lifetime. If Echo cannot retain a required strand across restart, Graft MUST use an approved durable observation representation or block that capability; it MUST NOT imply retention by keeping an in-memory handle.

At the cited pin, the supplied ADR reports copying forks, a retained-fork limit of 64, no retained-fork settlement, and ambiguity between INV-S3 and recovery semantics. Treat these as capability questions, not permissions. Measure fork cost and capacity; prove whether the limit counts active, retained or lifetime allocations and whether safe reclamation exists. Apply bounded admission, backpressure and a typed capacity refusal. Never silently evict, recycle, merge, truncate or reuse a live or retained context. Reclamation requires terminal operation outcomes, absence of required live references, verified retention disposition and a supported reclamation mechanism. If no mechanism exists, stop admitting new contexts at the supported limit; do not reset the history to evade it.

A base-worldline advance MUST NOT move an existing strand's fork coordinate. An explicitly requested rebase creates a new context or supported successor coordinate with recorded lineage and revalidated observations. No automatic merge, rebase, promotion or settlement is permitted. Importing a workspace observation into committed history requires a separately authorized, generated transition with source evidence, expected target basis and conflict/coverage validation. A Git commit is observed through the indexer, not manufactured by promoting an agent strand. Runtime settlement and application-level publication are distinct. Any future braid or strand settlement must use a supported Echo capability and an explicit Graft law; until then it is unavailable.

## 6. Structural observation law

A Git source point is not an observation. A structural basis binds a repository identity, exact source point (commit/tree or retained workspace observation), observation profile, policy scope, structural manifest and corresponding published runtime coordinate. Unpinned reads MUST resolve once to a concrete basis and disclose it; they MUST NOT drift between coordinates within a request. Multiple observations of the same commit under different profiles may coexist.

Keep separate:

| Identity | Meaning |
| --- | --- |
| Logical | A code entity within a defined identity domain. |
| Content | Canonical immutable structural value or source bytes, with domain separation. |
| Occurrence | A particular observation or intent submission, bound to its canonical input. |
| Basis | A particular observed structural world and scope. |
| Lineage | Evidence of relationships or continuity between entities or bases; not identity by itself. |

Content equality does not imply logical identity, and content inequality does not imply discontinuity. Distinguish identical symbols in different locations; represent ambiguous rename, move, split and merge lineage honestly. Canonical encoding, ordering, hash domains and versioning MUST be specified and tested. Store immutable extraction results separately from context-dependent relation resolution where feasible. Deduplication MUST NOT collapse distinct occurrences, bypass policy or erase provenance.

Every observation MUST bind actual observed bytes or their verified content identity, source location and source basis, parser/grammar/extractor/resolver artifacts and configuration, schema identity, observation policy and occurrence. Where external resolver inputs influence results, identify them or declare the limitation. Worktree observation MUST bind the bytes actually read and MUST NOT claim a coherent snapshot if consistency was not established. Source mutation during capture requires retry, an explicitly partial observation, or refusal. Confidential-file rules apply before prohibited data enters parsing outputs, persistent storage, logs, diagnostics, evidence bundles, caches or migration artifacts. Privacy-driven omissions MUST be represented without disclosing prohibited details.

## 7. Construction, coverage and publication

Separate basis construction from publication. Operation names below are conceptual; the generated contract specifies their final identities.

1. Begin a construction occurrence bound to the intended source, profile, scope and manifest.
2. Admit deterministic, bounded batches of parser facts and file versions; record outcomes and resume checkpoints.
3. Resolve relations against explicitly identified inputs and record failures, exclusions, unresolved relations and coverage.
4. Verify the manifest and required coverage through an admitted publication transition.
5. Atomically expose the immutable published basis and any applicable head update, with a publication witness.

Construction may span many ticks. Partial writes MUST NOT become a complete published basis. Completion MUST be established from the expected input manifest and verified processing outcomes, not counts asserted by the client. Concurrent or stale publication attempts MUST compare their expected construction identity and target head or explicitly publish a separate historical basis without overwriting a newer head. Repeated publication of the same occurrence must be idempotent. Cancellation and recovery MUST leave a distinguishable resumable or terminal construction state. Ordinary reads target published bases; explicit diagnostics may inspect incomplete constructions but MUST label them as such.

Coverage is query-specific. A complete manifest within an excluded scope is not universal coverage. Publication MUST record coverage of files, language support, parse success, relation resolution, policy exclusions and other relevant observation domains. A negative claim requires adequate closure for the predicate, not merely a published basis. Dynamic dispatch, reflection, generated code, external callers, unresolved imports and excluded files may prevent definitive conclusions. `dead-symbols` MUST distinguish no observed references within declared scope from proven unreachability; neither implies safe deletion without additional evidence. Partial or exhausted results MUST NOT be presented as empty complete results.

## 8. Host contract and governed reads

Keep parsing, extraction, policy, CLI, MCP, API and rendering in TypeScript. Keep runtime admission and recovery within the native host. Preserve `StructuralReadingPort` and evolve it explicitly where necessary. Replace the invented kernel protocol with a versioned host contract; do not make a fake authoritative. Echo MUST remain application-blind.

Use Wesley-generated codecs, package identities and operation laws. Check regeneration against pinned inputs and checked-in output. `native_rule_bootstrap` MAY be enabled only after explicit upstream approval of its precise generated-package installation use, presently proposed through `TrustedRuntimeHost::register_contract_package`. Restrict that capability to generated verified artifacts. Enforce the restriction with build/architecture checks and review; constructor-name matching alone is not a proof of no bypass. No handwritten native rule, handler, observer, arbitrary graph walker or direct state mutation may stand in for governed application semantics. Ordinary transport, lifecycle and validation plumbing is permitted. Remove the exception when the supported installation path no longer needs it. Ambyte adoption requires conformance on admissibility, effects, terminal outcomes, receipts, replay and recovery; version incompatible identities and retain old decoding/replay support where required.

Use framed JSONL between TypeScript and native host, with protocol version, request correlation, strict decoding, finite frame/queue/concurrency/response limits, explicit numeric and canonical encoding rules, backpressure, and stdout reserved for protocol. Daemon IPC may use a separately specified local transport. Transport correlation IDs are not durable operation occurrence IDs. Bind each occurrence to repository, context, operation identity, expected basis where applicable, and canonical input digest. Reject conflicting reuse. A timeout, disconnect or lost response does not prove non-execution. Resolve the original occurrence through recovery or a supported status operation before resubmission; never invent a new occurrence to retry ambiguity.

Distinguish receipt of a request, durable admission, settlement, committed effect, domain publication, refusal, deferral and indeterminate outcome using the actual pinned runtime contract. A WAL acknowledgement is not a committed effect. A receipt digest alone is not a proof of query correctness or coverage. Evidence MUST identify the verified artifact or durable record and the claim it supports.

Graph reads MUST use a supported governed path at the pinned runtime coordinate. P0-B MUST establish authorization, deterministic traversal/order, scope, resource accounting and typed exhaustion. Do not claim that Ambyte's bounded-read package provides a graph semantic bound when its contract forbids one. Respect Echo's graph-read installation and execution restrictions, including the unresolved upstream graph-read ruling cited as echo#1097. Do not smuggle traversal into an unrestricted host observer or mislabel a host-computed result as governed. If no legal path exists, file the upstream capability and block dependent gates. Pagination, if used, MUST bind continuation to the same basis, query and profile, with explicit completeness and deterministic ordering.

A reading envelope MUST convey requested and resolved basis, query identity, observation profile, coverage, completeness/exhaustion, execution substrate, observation origin, migration provenance and available evidence references. Separate those dimensions; `echo-native` denotes execution substrate, not contemporaneous observation. Imported and reconstructed facts retain their own provenance. Report unavailable, refused, incomplete and indeterminate outcomes distinctly.

## 9. Migration, authority and rollback

Inventory every legacy sidecar writer, observation type, retained worldline and evidence dependency before classifying data. Prove reconstructability against original inputs and observation profiles, not merely the continued existence of Git commits. A new parser or resolver run is a new reconstructed observation, not an original historical fact. Retain or import original evidence that cannot be faithfully reconstructed. Imported evidence MUST identify source artifact, original identities, mapping, origin and any verification limits; do not manufacture Echo receipts for past legacy events. Echo import receipts attest to import operations only. Preserve local history that cannot be derived from Git. Maintain a durable migration manifest with inventory, mapping, checksums, coverage, exceptions and disposition. Never discard unique evidence because its format is inconvenient.

Shadow indexing SHOULD consume the same captured extraction stream where possible; independently specified fixture expectations MUST establish correctness. Compare equivalent source bases, profiles, scopes, query semantics and coverage. Record and adjudicate discrepancies; known legacy bugs do not become the specification. Compare normalized semantics, not necessarily byte-identical substrate-specific evidence envelopes.

Authority is a durable policy per repository and surface (or inseparable consistency group), not an environment-variable fallback accident. Record authority epoch, qualified basis/profile, migration evidence and transition authorization. A request MUST pin its authority epoch; multi-surface operations MUST use compatible bases and authority or refuse.

| State | Rules |
| --- | --- |
| LEGACY | git-warp authoritative; Echo may be absent. |
| SHADOW | Legacy authoritative; equivalent Echo observations and readings compared without silently serving them as authoritative. |
| QUALIFIED | Explicit opt-in Echo use for qualified scope; authority and provenance disclosed; legacy remains available within stated migration policy. |
| ECHO_AUTHORITATIVE | Echo owns the surface; failures are typed and never trigger automatic legacy substitution. |
| RETIRED | Legacy implementation removed after all retirement gates; retained evidence remains accessible under its retention contract. |

Pre-cutover fallback MAY occur only under explicit policy and verified equivalence of requested basis, profile, scope, coverage and semantics. It MUST be disclosed and MUST NOT mask a refusal, exhaustion, or integrity failure as a successful equivalent answer. Cutover MUST establish a consistent migration checkpoint, resolve or fence in-flight work and atomically advance the authority epoch. Explicit rollback MUST establish target compatibility, preserve all newer evidence and fence outstanding authority; if the legacy store cannot represent later observations, rollback is unavailable until an approved preservation/reconciliation path exists. Restore service without silently reversing historical truth. Keep verified backups and test recovery and rollback before authoritative promotion. Retirement is not automatically reversible and requires explicit approval and evidence.

## 10. Distribution and compatibility

Ship the TypeScript main npm package and exact-version platform-specific optional native packages; intended initial targets from RFC 0001 are darwin arm64/x64, linux arm64/x64 GNU and win32 x64. Confirm platform support and libc policy explicitly; unsupported targets and omitted optional dependencies must be diagnosed. Before cutover, legacy-only installation remains usable where supported. Removing platform support requires explicit product approval, not accidental binary absence.

The release manifest MUST bind main version, host protocol, executable digest, target triple, Echo pin, schema/package fingerprints and supported storage formats, with a trusted release provenance mechanism. Verify the executable against trusted metadata before executing it, prevent substitution between check and launch within the stated threat model, and negotiate runtime compatibility before admission. Do not trust an executable's self-reported identity as its integrity proof. Do not search PATH or silently download/build binaries at runtime. `GRAFT_ECHO_HOST_BIN` is an explicit development override: verify against a separately authorized development manifest and report development trust; production authority requires the production trust policy. No bypass of schema, protocol or storage compatibility checks.

Publish platform artifacts before promoting the parent stable tag; verify actual registry artifacts and clean installation without Cargo, including upgrades, missing/corrupt/mismatched artifacts and platform-specific executable behavior. Lock dependencies and generated inputs; publish binary provenance and verification instructions. Incompatible storage MUST refuse before mutation. Supported migrations MUST be explicit, recoverable and tested; a downgrade MUST NOT open an incompatible WAL for writing.

## 11. Verification and gate settlement

A gate is satisfied only by verified acceptance evidence bound to the relevant source revisions, package identity, runtime pin, configuration and test corpus. A closed issue, merged PR, green unrelated check or elapsed time is not settlement. Changed dependencies invalidate affected evidence unless equivalence is established. File METHOD cards with explicit dependencies and evidence predicates; use Taskalisk to derive the ready frontier where available. Spikes may run concurrently; a blocked gate prohibits dependent production work, not independent research or preparatory tests.

```mermaid
flowchart TD
    A[P0-A: authorship approval] --> H[B1: host and ownership]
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

The DAG is a minimum dependency model, not a prohibition on incremental qualification. B5b covers every remaining dependent surface, including references/review/import diagnostics, blame, log/churn, refactor difficulty and precision code_find/code_show. Re-inventory the nine-tool scope and any CLI/API/sidecar consumer before retirement. B8 MAY execute separately per qualified consistency group once its relevant migration, platform, dependency and rollback evidence is verified; B9 requires all groups. BEARING slice 8 proceeds in parallel subject to upstream retention proof and its existing requirements; it is not subsumed by the first dead-symbol milestone.

| Gate | Evidence required |
| --- | --- |
| P0-A | Written upstream approval of exact generated installation mechanism and feature scope; reproducible registration on chosen pin. |
| P0-B | Real generated mutation plus governed reference count and dead-symbol query at a pinned basis; typed resource exhaustion, coverage and recovery equivalence. |
| P0-C | Realistic and adversarial bulk writes, crash recovery, fork capacity/cost and resource measurements; explicit supported deployment envelope and numeric performance ceilings approved before dependent production design. |
| B1 | Protocol conformance, exclusive ownership, occurrence recovery, authorization and fail-closed compatibility. |
| B2 | Measured lifecycle choice, working release prototype and qualification of supported platform installations. |
| B3/B3a | Generated construction/publication laws, immutable coverage, resumable indexing and deterministic batching. |
| B4 | Independent fixtures, equivalent-input differential tests and adjudicated mismatches. |
| B5a | Recoverable, evidence-bearing dead-symbol answer at an identified published basis with truthful coverage. |
| B5b | Each remaining dependent surface passes its own correctness, recovery, coverage and performance tests; cross-surface consistency established. |
| B6 | Retained workspace observations survive required lifecycle events; strand/retention semantics approved upstream and tested. |
| B7 | Complete writer inventory, verified migration manifest, reconstruction/import disposition and independently checked retained evidence. |
| B8 | Explicit fenced authority transition; clean distribution, recovery, rollback/preservation and consistency evidence for the affected scope. |
| B9 | Every dependent surface and supported target qualified; no remaining legacy authority or required runtime dependency; retained evidence accessible, backup/restore tested, removal approved. |

### 11.1 Required verification matrix

| Witness | Required outcome |
| --- | --- |
| Generation and registration | Pinned regeneration reproduces artifacts; only approved generated laws installed. |
| Independent correctness | Fixtures cover additions/removals, duplicate content, rename/move, unresolved references, branch/merge DAGs, parser/config drift and policy omissions. |
| Governed query | Pinned basis, deterministic results and bounded resource behavior with typed exhaustion. |
| Publication | Readers cannot see incomplete work as complete; stale/conflicting publication and repeat publication are handled correctly. |
| Crash injection | Before/after admission, during tick/indexing, after commit before response, before/after publication; original occurrence outcome recovered or honestly indeterminate. |
| Replay | Equivalent structural semantics and terminal outcomes after supported recovery; no duplicate effects. |
| Ownership | Concurrent startup, aliases, linked worktrees, daemon death/restart, lock contention, upgrade and unsupported shared storage fail safely. |
| Context isolation | Reads require no unnecessary fork; shared authorization, independent divergence, pinned fork coordinates and base isolation hold. |
| Retention/capacity | Disconnect, reconnect, restart, reclamation, exhaustion and unresolved settlement cannot erase retained evidence or mutate parents. |
| Confidentiality | Excluded material does not leak through index, WAL, diagnostics, cache, migration or export; scope limitations remain truthful. |
| Corruption | Corrupt WAL, manifest or package fails closed; never initialize empty replacement history silently. |
| Migration | Every legacy writer accounted for; original versus reconstructed provenance and import mapping verified; non-reconstructable data preserved. |
| Authority | Concurrent cutover, in-flight requests, multi-surface reads, failure and explicit rollback preserve authority and history. |
| Distribution | Actual npm clean installation and upgrade on every supported target; corrupt/mismatched/missing binary and override behavior verified. |
| Ambyte transition | Equivalent operation and recovery semantics, explicit identity/version migration, old evidence remains readable. |

### 11.2 Performance contract

Benchmark pinned equivalent workloads against git-warp where meaningful. Include small/medium/large repositories, deep and nonlinear histories, high-degree symbol hubs, sparse changes, repeated unchanged indexing, large files, unresolved relations, cold/warm startup, concurrent readers, multiple divergent contexts, fork exhaustion, recovery and historical reads. Measure wall time, CPU, peak memory, queue depth, facts per tick, read latency distributions, fork cost, WAL/storage amplification, bytes rewritten, recovery latency and unchanged re-index growth. Distinguish extraction cost from substrate cost. Retain fixtures, commands, environment, revisions, raw results and variance. Establish quantitative acceptance ceilings and resource limits from P0 evidence, with approved workload coverage and regression criteria before qualification. No arbitrary ceilings are asserted here. Unbounded duplication, unbounded queues or silent resource exhaustion are failures regardless of averages. Re-indexing unchanged input must not accumulate unbounded equivalent facts; distinct audit occurrences may be retained according to policy.

## 12. Open upstream dependencies

The following are not established by this ADR:

- Legality and precise scope of `native_rule_bootstrap` under Echo ADR 0014 (P0-A).
- Governed graph reads and their actual resource model, including echo#1097 (P0-B).
- Bulk write/fork economics and supported capacity at the chosen pin (P0-C).
- INV-S3 versus retained-fork recovery, reclamation, lifetime limits and settlement (P0-C for capacity; B6 for retention; D13 for any future settlement).
- Complete sidecar writer inventory and original-profile reproducibility (B7).
- Actual platform distribution and performance thresholds (B2 and P0-C).

An unavailable capability is an upstream issue and a dependency, not permission to implement an ungoverned substitute. If a P0 result falsifies the selected architecture within the required deployment envelope, record the finding and amend or supersede this ADR explicitly.

## 13. SHOULD / MAY / MUST NOT

### SHOULD

- Share captured extraction streams for shadow verification and use content-addressed reuse where scope and semantics permit.
- Coordinate pins with Jim while requiring independent product conformance.
- Provide cooperative cancellation, resumable deterministic batches, machine-readable coverage/authority explanations and a tested disaster-recovery runbook.
- Keep migration telemetry local or explicitly authorized; absence of telemetry never proves readiness.
- Extract shared host infrastructure only after Jim and Graft demonstrate common invariants.

### MAY (COULD; non-gating)

- Add a host broker, Merkle manifests, policy-isolated extraction caches, receipt-backed query caches, `graft doctor`, portable evidence export, or a WASM investigation.
- Develop structural bisect, time travel, semantic PR deltas, architecture assertions, speculative refactoring and Jim integration on explicitly identified bases.
- Introduce approved cross-context settlement after Echo supplies a governed mechanism and a separate law establishes authority and evidence preservation.

### MUST NOT (DON'T)

- Wait for Ambyte solely to preserve an obsolete sequence, or use Wesley as a permanent second authoring model.
- Introduce Graft vocabulary into Echo, handwrite bypass laws or conflate generated scaffolding with proven semantics.
- Equate a client connection with causal identity, reset history to evade capacity, or silently merge/rebase/promote a strand.
- Confuse missing evidence with absence, published scope with universal completeness, receipt existence with correctness, or WAL acknowledgement with committed effect.
- Infer logical identity solely from hashes, reconstruct historical observations without provenance, or discard unique evidence.
- Automatically switch authoritative substrates, retry ambiguous writes under a new identity, execute unverified binaries, or use issue closure/time elapsed as acceptance.
- Expand the migration into a general RPC framework, distributed database, monorepo restructuring or unrelated UI rewrite.

## 14. Consequences and non-goals

Graft gains a native deployment artifact, a daemon-managed repository runtime lifecycle, explicit observation and authority laws, and a stronger obligation to qualify structural claims. Costs include platform distribution, ownership coordination, migration, retention, resource measurement and upstream dependency work. These are accepted design costs, not proof that the capabilities exist. Parsing, policy and user-facing surfaces remain in TypeScript; existing response semantics stay compatible until their migration is explicitly qualified. No distributed multi-host write protocol, shared Jim/Graft WAL, unrestricted graph access or general-purpose framework is authorized by this decision.

## 15. Immediate work

Create dependency-ordered METHOD cards with evidence predicates; open upstream authorship, graph-read and retained-strand questions; run P0-B/P0-C and the packaging prototype subject to applicable upstream constraints; begin the independent fixture oracle and sidecar writer inventory in parallel. Prepare the implementation design packet required by `AGENTS.md`; finalize production host design only after the P0 gates settle. Update ROADMAP and BEARING to reference this ADR and distinguish first-surface qualification from retirement. Record actual ratification metadata rather than inventing an approval event.

The first product milestone is a real, recoverable, receipt-backed structural reading on Echo at an identified published basis with truthful query-specific coverage. The migration is complete only when all relevant authority and retirement predicates are independently verified.

**No evidence, not done.**
