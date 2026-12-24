# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Durable-grant maintenance (internal, G6.7, #152)**:
  `createDurableGrantMaintenance` keeps a `durable-grant` binding up to date
  between sessions while a host-issued grant is live. The grant record carries
  an opaque grant ID, an expiry and a revocation epoch (never a bearer token).
  An expired or revoked grant pauses the binding automatically
  (`authority-expired`), bound to the grant version observed so a concurrent
  renewal is not paused; frozen history stays readable. A lower epoch never
  replaces a grant and a revoked epoch never reactivates. `grant` is read-only
  and returns a fresh projection. Resuming a durable-grant binding now needs a
  live grant, and pauses it again if the grant lapses or cannot be read during
  the resume or before a crashed resume is recovered; that recovery stays pending
  while the resume's lock is held, and also needs an intact registration. Grant replacement and the
  pause that follows a lapse or revocation are serialized per binding. Forgetting a
  workspace's history is refused until its grants are revoked, and keeps the revoked
  records as epoch floors. Quarantined records fail closed.

- **Forget plans (internal, G8.3, #165)**: `createWorkspaceForgetter` plans the
  deletion of one workspace's Graft-managed registry, cache and history records
  without mutating anything, then commits the reviewed plan through the
  journal so the commit deletes exactly the reviewed set (its `executor` plugs
  into the G5.7 commit engine as `forget`). The plan discloses audit residue
  (consent receipts, plans, journal, claims, fence) and the exclusion posture;
  forget never changes exclusion policy, so an excluded-and-forgotten location
  stays excluded. Unreadable or mismatched records, active history,
  provider data and an unreadable exclusion registry refuse planning; a plan is
  stale if any target, the fence or the exclusion posture changed. Authorization
  is rechecked before any result that reveals store state. A target that
  vanishes mid-commit is reported as failed, a store claim left by an interrupted
  activation is found and deleted, registry metadata is removed under both of its
  writers' locks, and recovery stops if another forget moved the fence while it
  waited. A binding is deleted before its registration, manifest, consent and store
  claim, which stay if it does, and a binding activated after review makes the plan
  stale. Each consumer of the shared mutation journal now
  reconciles only its own records; before, one could quarantine another's crashed
  operation and block its recovery. Forget
  confirms and renews its exclusion lock before every removal and stops, reporting
  `partial`, once the lock is lost. It discloses workspace records it does not know,
  and a caller whose authority lapses after deletion began gets `undisclosed`
  instead of a refusal. Recovery never aborts a live commit and keeps the records of
  a binding that was activated again. The record store no longer reads, lists or
  removes through a symlinked directory. That includes the managed root itself: a
  symlinked root, which writes already refused, used to work for read-only use and is
  now refused for reads too. A digest-guarded record-store `remove` now refuses an invalid record in
  place instead of quarantining it. No public tool yet.

## [0.15.0-alpha.0] - 2026-12-07

Prerelease on the npm dist-tag `alpha`; see `docs/releases/v0.15.0-alpha.0.md`.

### Fixed

- **`ensureParserReady()` on Node 20.11 (#559)**: the bundled grammars now load
  one at a time. Loading them concurrently raced in `web-tree-sitter` 0.20.8 on
  Node 20.11 (`bad export type for tree_sitter_<lang>_external_scanner_create`),
  so the root entry could not start the parser on the minimum supported Node;
  0.14.0 has the bug. The `./browser` entry shares the fix. CI now installs the
  packed tarball and starts the parser from both entries on Node 20 and 22
  (`scripts/check-packed-parser.ts`).


- **Rust syntax spans now include comments, strings, numbers and keywords (#549)**:
  `syntaxSpans` and projection bundles for `.rs` buffers classify `line_comment`,
  `block_comment` (doc comments included), `string_literal`, `raw_string_literal`
  and `char_literal` as one span each, integer and float literals as numbers, Rust
  keywords (`fn`, `let`, `pub`, `struct`, `impl`, `use`, `mut`, `match`, `self`
  and others), `primitive_type` as a type, function, struct, enum and trait names,
  and struct fields as properties. Before, a Rust file produced only variable,
  type, punctuation and operator spans. TypeScript, JavaScript, JSON and every
  other grammar are unchanged: each language adds only its own node types and
  keywords, and recorded fixtures from before the change pin that. Python and Go buffers also gain keywords (`def`, `is`,
  `not`, `and`, `None`; `package`, `func`, `defer`, `range`), Go interpreted
  string and rune literals as strings and integer, float and imaginary literals
  as numbers, and are covered by
  fixtures. `classifyLeaf` and `collectSyntaxSpans` (also exported from the
  browser entry) gain an optional trailing `lang` argument; omitted or unknown
  values keep the previous rules.

- **repo-local-init restart tests no longer flake under load (#531)**: the
  simulated-crash hook now signals arrival instead of the test polling the
  filesystem for a fixed iteration count. Test-only change.


- **Mutation-journal test flake under load (#502)**: the "aborts a prepared
  operation" test waited a fixed 20 ms for the prepare write, so under load
  reconcile ran first and teardown removed the store under the pending
  operation (ENOENT). The test now waits for the apply callback to be entered,
  which happens only after the prepared record is durable. No production change.

- **Rollback restore fence (internal, #473)**: `rollbackManagedStore` now
  journals `rolling-back` before restoring records, and opens refuse while it
  is in that state, so a crash mid-restore can no longer leave the store
  reporting the newer major over older-shaped records; a retry finishes the
  rollback. An opener stalled inside `apply` that loses its marker
  compare-and-set to a rollback restores the journaled backups instead of
  leaving migrated records behind.

- **Docker test image git pin**: the `Dockerfile` installs `git~2.54` instead of
  `git=2.54.0-r0`. Alpine stopped serving `2.54.0-r0` after `2.54.1-r0` landed,
  so `apk add` failed and the `test (20)`/`test (22)` jobs failed on every PR.
  The minor-version pin keeps git on 2.54.x and survives Alpine patch updates.

- **Fallback reference counts no longer claim the requested revision**: when
  the committed reference scan fails and the structural reading port answers
  from WARP graph counts, the reading now reports `freshness: "incomparable"`
  and a `warp-indexed-graph` basis that records the `requestedRef` without
  claiming it, instead of `freshness: "current"` at the requested ref.

- **`code_find` is no longer an oracle for secret files**: confidential files
  (`.env`, `.env.*` except `.example`, `*.pem`, `*.key`, `credentials.*`) are
  never parsed on the live path, and their symbols are dropped from WARP-index
  matches before any file is loaded, whatever reason their refusal would
  display. Previously a query matching a symbol only in, for example,
  `credentials.ts` returned a refusal naming that file with its size, while a
  non-matching query returned zero matches.

- **`code_refs` is no longer an oracle for secret files**: confidential files
  (`.env`, `.env.*` except `.example`, `*.pem`, `*.key`, `credentials.*`) are
  removed before the text search runs, whatever reason their refusal would
  display, so `dist/.env` is excluded although it is refused as
  `BUILD_OUTPUT`. Previously a query matching only a secret file returned a
  refusal naming it with its size, while a non-matching query returned zero
  matches, which let a caller test guesses at a secret's content.
  `provenance.filesSearched` now counts only the files actually searched.

- **A changed reread is never reported as unchanged by a hash collision**: the
  observation cache identified content by 32-bit FNV-1a, and two realistic
  one-line files (`export const limit = 33149;` and
  `export const limit = 908276;`) shared a hash, so `safe_read` answered
  `REREAD_UNCHANGED` and `file_outline` served the old outline. Content is now
  identified by `sha256:<hex>` over its UTF-8 bytes, the SHA-256 of the
  observed bytes on the read path; a string with a lone surrogate is hashed as
  UTF-16LE code units under `sha256-utf16le:` so it cannot alias U+FFFD.
  Identities recorded before this change never match, so old entries are
  reparsed rather than suppressed. The pure SHA-256 used by the review digest
  moved to `src/contracts/sha256.ts` and is shared.

- **Sludge scan no longer crashes on untyped JavaScript parameters**:
  `doctor --sludge` failed with `Cannot read properties of undefined` as soon
  as it reached a JavaScript function whose first parameter had no type
  annotation, and that one file aborted the whole scan. web-tree-sitter
  returns `undefined`, not `null`, for a field the node's type does not define
  at all, and the detector only guarded against `null`. A whole-repository
  scan of graft now completes.

- **Tests never run a stale `dist/`**: a Vitest global setup rebuilds `dist/`
  with the repository's own build before any test starts, and before each
  watch-mode rerun, whenever it is
  missing or any of its files is not newer than every file and directory under
  `src/`, `tsconfig.json`, `tsconfig.build.json`, `package.json` and
  `pnpm-lock.yaml`. Before this, the CLI integration test built only when
  `dist/cli/entrypoint.js` was absent and the sidecar test never built, so an
  old build could run in place of current source. A run after a source edit
  now spends a few seconds rebuilding; a run with a current `dist/` only scans
  file times. Compiler diagnostics that still emit output print a warning and
  the run continues; `pnpm typecheck` stays the type gate. If `src/` or one
  of those config files is missing, the setup fails and names it instead of
  accepting the old build. A `dist/` that lacks the `.js` of any `src/`
  module is rebuilt. The setup builds into a private directory beside
  `dist/` and replaces `dist/` by rename only once that build is complete,
  so `dist/` is never a partial or mixed build and a build that fails leaves
  it as it was. A source saved while that build runs is not accepted as
  built: the setup rebuilds, and fails leaving `dist/` as it was if sources
  change under three builds in a row, or if three builds in a row produce
  output no newer than their inputs, naming the stale output. A source
  dated in the future fails the setup, naming the file, before anything is
  built. Two Vitest processes in
  one checkout need no lock: each builds privately and publishes a complete
  build, and one checking `dist/` while the other replaces it treats it as
  stale instead of failing.

- **Test repo cleanup**: temp Git repos created by the test helpers turn off
  automatic maintenance and gc, and `cleanupTestRepo` (now async) retries a
  removal that fails with `ENOTEMPTY` or `EBUSY` a few times with a short
  backoff, printing a warning on every retry; any other error, or the last
  retry's error, fails the test. It attempts both the repo and its graph root
  even when one removal fails.

- **Refused automatic authorization**: when a routed daemon call cannot
  persist the default authorization for its workspace, Graft now discards that
  worktree's cached routed binding, as an unauthorized route already did. The
  next admitted call starts a fresh workspace slice instead of reviving the
  refused one's governor and cache state.

- **CLI index path aliases**: `graft index --path` canonicalizes an existing
  requested working directory before worktree containment checks, so symlink
  aliases no longer misclassify in-worktree paths as escapes.

- **Monitor fallback re-anchoring**: when a persistent monitor falls back to a
  different authorized worktree, it clears the prior sidecar's checkpoint and
  fully seeds the new worktree-keyed sidecar even when both anchors have the
  same `HEAD`.

- **Non-mutating graph-root admission**: sidecar opening no longer changes the
  mode of a pre-existing graph root or managed path component. Existing storage
  must already be a private directory; unsafe paths fail closed unchanged.

- **Concurrent sidecar opening**: exact simultaneous opens coalesce within one
  process, while first-time bare-repository installation is atomic across
  processes. Callers can no longer observe a partial sidecar or race its Git
  configuration.

### Changed

- **Release workflow publishes prerelease versions to a non-`latest` dist-tag
  (#550)**: a tag such as `v0.15.0-alpha.0` now publishes with
  `npm publish --tag alpha` and the GitHub release is marked `--prerelease`.
  The tag is the first prerelease identifier when it is one of `alpha`, `beta`,
  `rc`, `canary`, `dev`, `next`, `nightly`, `preview` or `snapshot`, else `next`
  (npm refuses a tag that is a valid semver range, so free-form identifiers are
  not passed through); a plain version still publishes to
  `latest`, now passed explicitly. A prerelease can never move `latest`. The
  logic is `planRelease` in `src/release/release-plan.ts`, run by
  `scripts/release-plan.ts`, and is tested. Before, npm refused a prerelease
  version without `--tag` at the final job.


- **Dead symbols state their terms (schema `2.0.0`)**: `graft_dead_symbols`
  and `struct_dead_symbols` return `residualPosture`, derived from
  `currentTreeCoverage` (the indexable files at `HEAD` the index covers, with
  excluded and missing files), and `history`, which states that the answer
  examined only observed index history: how many indexed boundaries exist and
  were compared, the earliest and latest examined, whether `maxCommits`
  narrowed it, and that changes between boundaries are not observed. Each dead
  symbol carries `lastObservedPresentAt` and `firstObservedAbsentAt` instead
  of `removedInCommit`, which named the first absent boundary as though it
  were the removing commit. `graft.mcp.graft_dead_symbols` and
  `graft.cli.struct_dead_symbols` advance from `1.0.0` to `2.0.0`; strict
  clients must select the v2 validators.

- **`code_refs` reports what it left out (schema `3.0.0`)**: every response
  carries `skipped`, counting matches in files omitted for relevance
  (`BINARY`, `LOCKFILE`, `MINIFIED`, `BUILD_OUTPUT`, `GRAFTIGNORE`) or that
  could not be loaded (`UNREADABLE`), by reason, and `contentDenial`, which
  states that confidential (`SECRET`) files are not searched and not counted.
  `graft.mcp.code_refs` advances from `2.0.0` to `3.0.0`; strict clients must
  select the v3 validator.

- **Actor-isolated WARP sidecars**: production MCP, daemon worker, persistent
  monitor, API, and graph-backed CLI paths persist WARP state in private bare
  repositories keyed by canonical repository, worktree, and actor identity.
  Worker boundaries carry the locator's canonical graph root together with the
  terminal repository path; sidecar opening rejects an omitted root instead of
  inferring storage authority from path ancestry.
  Source repositories receive no WARP refs, objects, config, or hooks. Existing
  source-repository `refs/warp/*` are left untouched and are not imported.
  Separate one-shot CLI processes in one worktree intentionally share the
  stable CLI actor lane; independent MCP sessions remain actor-isolated.
- **Copy-in-only Docker tests**: every supported Vitest path builds a pinned
  Docker image from a source copy that excludes the live `.git`, scrubs remotes
  and linked-worktree pointers after copying, disables network for every
  post-copy build step, and executes without network, host mounts, Linux
  capabilities, or a host-side fallback. The base digest and Git package are
  exact, each invocation uses a unique image reference, and the runner rejects
  unsafe image overrides before invoking Docker.

- **Sidecar-keyed WARP residency**: the bounded resident pool from 0.14.0 now
  keys each resident by `(repoId, worktreeId, writerId)` and opens it as that
  identity's isolated sidecar under the configured graph root. Linked worktrees
  of one repository therefore occupy separate resident slots and can never
  share a pinned handle. `InMemoryWarpPool` takes an options object carrying
  `graphRoot`, an optional sidecar opener, and the existing capacity options,
  and `WarpResidentPool.acquire` takes the full workspace identity plus writer
  lane instead of a `(repoId, writerId)` key and worktree root.

### Added

- **Browser-safe single-buffer core (#545)**: new subpath export
  `@flyingrobots/graft/browser`. It exposes `StructuredBuffer`,
  `createStructuredBuffer`, `createProjectionBundle`, syntax spans and classes,
  diagnostics, outline, folding, selection, rename preview and diff, the
  projection registry and profile resolver, and the structured-buffer types,
  with no Node built-ins, git-warp, plumbing, MCP SDK or Bijou imports.
  Parser wasm is injected with `configureParserWasm({ runtime, languages })`
  (URL, `URL`, bytes or a function), and only the supplied languages load; an
  unsupplied one reports `UNSUPPORTED_LANGUAGE`. The root entry point is
  unchanged in exports and results and still loads the bundled grammars by
  default. It now resolves them with `import.meta.resolve` (available in Node
  20.6 and later), so a host that lacks it, such as some VM-module test
  runners, must call `configureParserWasm`. Repository-level APIs and the CLI
  projection providers stay out of the subpath. Needs a minor version bump when
  released.

- **Managed store diagnostics (G1.8, #110)**: `graft doctor store [--json]`
  reports whether the managed store under the Graft root is intact:
  version marker, migration journal, identity record and every workspace
  record, as `uninitialized`, `healthy`, `attention` or `unsafe` (exit code 1
  unless healthy or uninitialized). It is read-only: every read is
  non-quarantining and lock-free, so a corrupt record is reported where it
  lies and a missing root is not created. A record that is gone but has a
  quarantined copy reads as quarantined, and workspace records must match
  their key. The report is a fresh projection of closed codes, numbers and
  validated workspace IDs; no record content, path or error text appears in
  it. `graft protocol-version` is now listed in help; `graft daemon status`
  and `graft protocol-version` already existed.


- **Operation explanation (internal, G3.9, #129)**: `OperationExplainer.explain`
  answers why one receipt-named operation was allowed. `ReceiptIssuer` can
  retain each receipt in a `ReceiptLedger`: session-only, in memory, 15 minute
  TTL, bounded capacity, stored as a path-free projection. Only the grant the
  receipt was issued to can explain it, and an unknown, foreign, expired or
  lost ID all give the same `not-granted`. Each explanation re-checks that the
  grant still covers the named view, root or object, and returns a fresh closed
  shape (`assertExplanationShape`) with no host path, view root or credential.
  Explaining never mutates the ledger. MCP/CLI wiring is a later slice.

- **Deterministic observation promotion (internal, G3.4, #124)**:
  `observeAfterSuccess` runs an operation and, only when it succeeded, registers
  the workspace it ran in under Graft home: a Git workspace under a granted
  root or an explicitly opened non-Git root. An ad hoc file or object operation,
  a failed operation, a `no-store` workspace and an excluded workspace register
  nothing, and the target repository never gains `.graft`. Workspace ids are
  derived, the first incarnation id is derived from the workspace id (racing
  first observations converge on one record set), and the incarnation starts
  `unknown`, so no durable state can attach yet. A repeat observation only moves
  `lastObservedAt` forward through a generation-fenced write (new
  `WorkspaceRecordRegistry.touchObserved`, plus `hasQuarantined`). Quarantined
  workspace or incarnation records and an unreadable exclusion registry fail
  closed. The grant is re-checked before every write and before any refusal
  that reveals store state, and exclusion is re-checked after the write. The
  request is deep-copied once as plain data; the outcome is a closed shape
  (`isPromotionOutcome`). A promotion that cannot complete never fails the
  operation. No public tool, MCP or CLI wiring.

- **Ephemeral fallback (internal, G3.8, #128)**: `safeReadWithEphemeralFallback`
  runs the daemon path first and, only when it reports `daemon-unavailable`,
  `protocol-incompatible` or `store-unwritable`, reads in-process through the
  same opened-root policy path. The receipt says `runtime: "in-process-fallback"`
  with registry and cache storage `none`, names only the opened-root scope, and
  carries no workspace or host path. `resolveFallback` refuses history
  operations and operations that are not policy-equivalent. A daemon refusal or
  success is returned unchanged and never retried in-process. The caller is
  authorized again before any answer that reveals store state and after the
  read, so a grant revoked mid-read refuses. The request is copied once as plain
  data and validated (an own `__proto__` key is rejected). Nothing is written
  to the target, the registry or a cache. No public tool.

- **Include and exclude plans (internal, G8.2, #164)**:
  `createExclusionLifecycle` plans an `exclude` or `include` without writing
  or moving any record, and commits the reviewed plan through the journal. The
  exclusion registry is the fence and is written by one compare-and-set, so a
  plan reviewed before any registry change (including another workspace's)
  refuses with `FENCE_STALE`; a binding that changed or appeared refuses with
  `OPERATION_PLAN_STALE`. Exclude fences the workspace first, then pauses its
  active bindings (`operator`) and preserves every record. Include removes the
  exclusion and touches no binding: tracking never resumes on its own. A
  corrupt registry or binding refuses (`EXCLUSION_UNREADABLE`,
  `BINDING_UNREADABLE`) and is left where it is. The host `authorize` check
  runs again before any refusal that reveals store state. Restart reconcile
  finishes the pauses of an exclude that crashed after its registry write, and
  quarantines an outcome it cannot prove. `createExclusionExecutors` gives the
  G5.7 engine its `exclude` and `include` executors. Registry `get` accepts
  `{ quarantine: false }`, and `exclude`/`include` accept `expectedGeneration`.
  No public tool.

- **Outline cache (internal, G4.4, #133)**: `createOutlineCache` stores and
  reuses single-file parser outlines through the retained cache stack. The
  caller supplies the file snapshot it observed now (identity, size, mtime and
  a known content digest) and a parser identity; both are part of the artifact
  ID, so a replaced or changed file, a new parser, another view or another
  incarnation is a miss. The view must provably contain the file, workspace
  and visibility context come from the live grant, authorization is re-read
  after every await, and an untrusted stored record is `quarantined` rather
  than served or regenerated. Results are fresh closed-shape projections. No
  tool reads it yet.

- **Truth-aware filtering (internal, G4.7, #136)**: `createTruthAwareCache`
  wraps the aggregate cache and labels each answer by what the requester can
  honestly be told. An unfiltered aggregate is `complete`. When inputs were
  hidden, a `restricted-scope` claim gets the filtered aggregate as `partial`,
  while a `whole-scope` claim (dead-symbol or "never referenced" conclusions)
  gets `insufficient` and no aggregate. An opaque aggregate over hidden inputs
  is `insufficient`. Nothing reveals a count or path of what was hidden. The
  claim is validated before the cache is read, results are fresh projections,
  and quarantine still fails closed. No public tool.

- **Read-only session admission (internal, B1' T13a, #388)**:
  `HostSupervisor.admitSession` admits `{ mode: "read-only" }` without
  allocating a strand: the decision is made in the daemon and nothing is sent
  to the host. Every divergent-context allocation is refused `unsupported`,
  the 65th like the first, because the host never reaches the pin's
  fork-capacity refusal; any other shape is refused `malformed`. The result is
  a fresh named projection. Lazy strands and typed `exhausted` are T13b. No
  public tool.

- **Scoped status and list on the daemon route (#493)**: `startDaemonServer`
  accepts a host-supplied `scopedControlPlane` (`ControlPlaneDisclosure`) and
  then serves `POST /control/v1/status` and `POST /control/v1/list` on its
  restricted socket. The credential travels only as `Authorization: Bearer`.
  A narrowed grant gets redacted detail with no parent root or count; refusals
  stay distinct (`401` unknown, expired or revoked, `403` not-granted, `400`
  invalid request) and unknown and not-granted remain identical. Bodies are
  bounded, answers are fresh validated projections, and without the option no
  `/control/` path is served, so existing behavior is unchanged. The daemon
  has no production grant issuer yet; the host supplies the service.

- **Projection cache (internal, G11.5)**: `createProjectionCache` stores and
  reuses G11.4 document projections through the retained cache stack. A hit
  needs the caller's live grant (workspace and visibility context come from
  the view registry, never the caller) and an artifact ID derived from the
  view, incarnation, source snapshot, converter version and hash, and options,
  then a strict parse and attach check of the stored record. Authorization is
  re-read after every await, so a grant revoked mid-read gets only the
  authorization refusal. A record that does not describe its key is reported as
  `quarantined` (fail closed, no path, never regenerated around). Requests are
  deep-copied once and refused unless exactly the request shape; results are
  fresh closed-shape projections. No public tool.

- **Occurrence recovery (internal, B1' T7)**: a native host restarted over a
  WAL rebuilds its occurrence index before it reads a frame. Committed and
  rejected occurrences keep their stage, a submission Echo accepted but never
  decided (`AcceptedPending`) is re-admitted and settled once under its
  original submission identity, and an outcome Echo cannot interpret is
  `indeterminate`. A resubmission after a crash adds no second effect, and a
  changed binding is still `occurrence-conflict`. A WAL, record or storage path
  the host cannot read stops it with exit code 4 and leaves the files
  untouched, so no empty history replaces a damaged one; a package that does
  not verify keeps exit code 3 and is checked before the WAL is opened. A torn
  tail record is discarded by Echo and the host serves the history before it.
  Measured recovery cost is about 0.8 to 1.2 ms per occurrence node when each
  occurrence has its own tick, far above the Table 1a bulk-tick budget of
  65 microseconds; see the T7 design packet. No Graft caller submits mutations
  yet.

- **Object-only `safe_read` (internal, G3.1)**: `safeReadThroughFileObject`
  reads one authorized file object through the same single-observation policy
  as an opened-root read. The object id resolves only for the credential's own
  grant, so another session's object, a root id, a released id and an unknown id
  yield no read and no receipt. The receipt names only the `file-object` scope
  (no workspace), nothing is registered or written to the host, and authority is
  re-checked after the read so a revoked grant or released object discloses
  nothing, not even a refusal. An object has no name: policy runs against a fixed
  label, so name-based policy cannot apply and a caller cannot supply a policy
  path. The result is a closed projection with no path, and a refused read
  carries no digest or size. `createFileObjectReader` bounds a host-opened
  descriptor by both reported size and bytes read and refuses non-regular files
  before reading. No public tool.

- **Workspace-routed `read_range` (internal, G3.5)**: `readRangeThroughWorkspaceView`
  returns a bounded 1-based line range of one file beneath a `workspace-read`
  view, through the same opener, policy, incarnation and receipt gates as the
  routed `safe_read` and `file_outline` (receipt rule `workspace-routed-range`).
  The range is validated before anything is opened (safe integers, start at
  least 1, end not before start, start within the file), is capped at 250 lines
  and clipped at end of file, and is cut from the same observed bytes as its
  basis digest. A second observation confirms the bytes; a rewritten file is
  reported `stable: false` with no content and no basis. Refused, missing and
  non-UTF-8 paths carry only a reason. The result is a fresh plain-data
  projection checked by a strict closed-shape guard. Authorization is decided
  before any range refusal is revealed. Nothing is cached or written to the
  target. No public tool wiring yet.

- **Cache inspection (internal, G4.9)**: `createCacheInspector` gives an
  authorized, redacted, read-only view of the durable derived cache.
  `inspectView` (any `workspace-read` grant on that view) reports only that
  view's artifacts as kind, ID, size, transform, input count and a state
  (`servable`, `expired`, `stale-epoch`, `excluded-input`); `inspectWorkspace`
  needs workspace authority and reports per-view counts and workspace usage, so
  a docs-only view never receives source-wide facts. No path, snapshot,
  payload or global total is returned, unknown and not-granted are identical,
  a grant revoked mid-scan discloses nothing, and a quarantined record fails
  closed. It deletes nothing. No public tool.

- **Outage behavior (internal, G10.7)**: `resolveOutage` answers whether a
  hook allows or blocks a native read when the daemon or classifier is down.
  `off`, `advisory` and `balanced` always fail open; `strict` and
  `hook-lockdown` follow a validated fail-open or fail-closed config and default
  to fail-open. Every decision reports `osEnforced: false`: a block comes from
  the instrumented client hook, never an OS sandbox. `createOutageNoticeThrottle`
  warns once per session and outage kind through a durable record that survives
  restart, fails closed on a quarantined record (no warning, never a changed
  allow or block), and never throttles or touches state for a fail-closed block.
  No public tool or hook wiring yet (G10.4 to G10.6).

- **Historical feature adapters (G7.8)**: `graft_dead_symbols`, `graft_churn`,
  `graft_log` and `graft_blame` answer through binding selection and coverage
  rules when the runtime supplies a managed-history source
  (`ToolContext.getHistoryFeatureSource`). A docs-only, gapped or otherwise
  insufficient binding is refused with `INSUFFICIENT_HISTORY_COVERAGE`
  (never a repository-wide dead-symbol claim); ambiguous bindings are listed,
  never merged; unavailable, corrupt or untracked workspaces are refused with
  their code. A paused binding still answers, with `historyEvidence` marked
  `frozen`. Refused calls never run the underlying reader. Without a source the
  tools keep their repo-local behavior; the managed-store runtime wiring is
  not part of this slice.

- **Projection artifact envelope (internal, G11.4)**: `buildProjectionEnvelope`
  wraps the G4.1 artifact envelope with the document source snapshot, converter
  name, version and executable hash, projection options and their digest. The
  transform version derives from the converter and options, so changing either
  yields a new artifact ID and a named attach miss (`source-`, `converter-` or
  `options-mismatch`, after the workspace, incarnation, view, policy and
  visibility checks). Projections store under the G4.2 `documents` partition per
  incarnation and view. `parseProjectionEnvelope` and `parseStoredProjection`
  deep-copy and validate once, reject unknown, inherited, accessor and
  mistyped fields, return fresh records, and require a stored record to match
  its key and converter; only `projected` provenance is storable. No public
  tool and no cache reads yet (G11.5).

- **Aggregate provenance (internal, G4.6)**: `createAggregateCache` wraps the
  epoch cache for map and index artifacts. A path-partitioned aggregate is
  filtered to the paths the requester may currently see (no count or path of
  omitted entries is returned); an opaque aggregate is regenerated (a miss)
  rather than filtered; any allowed input whose snapshot changed or vanished
  regenerates, so a same-path replacement never reuses old facts. A stored
  payload that does not match its envelope inputs is a miss. Results are fresh
  projections and caller values are copied once. No public tool.

- **Strict mode (internal, G10.4)**: the `strict` guidance mode blocks a
  content read unless it is clearly small (default 50 lines and 2048 bytes,
  inclusive) or its workspace-relative path matches an explicit allowlist
  (`.ext`, `dir/`, or exact path; no globs). Outlines are blocked as in
  `balanced`, refusals stay with governance, and a strict block is never
  throttled or state-dependent. Invalid options throw instead of widening
  policy. Not hook wiring and not OS enforcement.
- **Retention and budgets (internal, G4.8)**: `createRetainedCache` gates
  durable cache puts on a per-view, per-workspace and global byte budget
  (`budget-exceeded`, naming the tier) and misses `expired` past the
  workspace's `ttlDays`; an artifact with no readable age counts as expired.
  Puts in one process serialize so concurrent puts cannot jointly overshoot.
  `createCacheMaintenance` never deletes: it selects exact targets (excluded
  input, stale epoch, expired, then oldest over budget) and hands them to the
  G5.6 pruner as a reviewed plan, whose selection gains an exact `targets`
  filter. A quarantined metadata or floor record fails closed. A valid put
  after a floor raise now replaces a stale-produced artifact instead of
  returning `exists` (#511); the read path stays side-effect free. No public
  tool.

- **Exclusion matching and precedence (internal, G8.1)**:
  `createExclusionPolicy` decides each operation for a workspace location in
  the exclusion registry. An excluded workspace and every view or history
  binding under it block cache reads, historical queries, durable writes,
  background maintenance and automatic prune with `WORKSPACE_EXCLUDED`, and
  still allow ephemeral reads, status, planning and explicit deletion. An
  unreadable registry blocks with `EXCLUSION_UNREADABLE`, and an unknown
  operation is blocked. `createPolicyCache` takes an optional `exclusions`
  policy (excluded: miss or refusal, re-checked after the artifact is read),
  and session-bound maintenance always enforces it on open and update, with a
  re-check before history changes. Exclusion deletes nothing and `close` stays
  allowed. No public tool; include/exclude plans are G8.2.

- **PDF page provenance (internal, G11.3)**: `projectPageProvenance` turns a
  G11.2 conversion into a page map (1-based pages with UTF-16 offsets into the
  converter text), `[graft:page N]` markers in a reading-aid text, coverage
  (`full`, `partial`, `none`), layout confidence (`none`, `low`, `high`) and
  warnings. The map comes from the converter's page separators and is refused
  as `INCONSISTENT_CONVERSION` when the page count, text hash or coverage
  disagrees with the text; marker-shaped page text only adds a warning.
  Non-converted outcomes carry just the outcome name. `high` means no known
  problem was detected, not that reading order was verified. `parsePageProvenance`
  validates a stored record strictly. No public tool; the envelope is G11.4.

- **Converter file-read restriction (internal, G11.1a)**: the macOS converter
  sandbox now denies file-content reads and directory listings outside the
  scratch directory, the converter's install roots (`installRoots`, default the
  executable's directory; pdftotext uses its Homebrew prefix) and a fixed
  system allowlist. The `fileReads` guarantee label is `allowlist-only`;
  `unrestricted` no longer exists. Metadata (stat) and the names under `/`
  stay visible. A converter that needs an undeclared file fails closed.
  Closes #347.

- **Paused and unavailable history receipts (internal, G7.7)**:
  `createHistoryEvidenceBuilder` returns one `history-evidence` record per
  historical answer. An assessed record names the binding, tracking scope,
  lifecycle and pause reason, the frozen watermark, projected coverage, gaps,
  both completeness dimensions and the feature verdict. `freshness` is
  `frozen` for a paused binding and `unverified` otherwise; there is no
  "current" value. Unavailable, corrupt, quarantined, ambiguous and absent
  bindings give refusal records with their code and no watermark, coverage or
  binding ID. The request is copied once as plain data, the selection happens
  once per build, and a record stored under the wrong key fails closed. No
  public tool; adapters are G7.8.

- **Capability-epoch invalidation (internal, G4.5)**: `createEpochCache` wraps
  the policy cache and serves an artifact only if it was produced, and is
  requested, under a grant epoch at or above its view's durable floor.
  `raiseFloor` (revocation or scope narrowing) only rises, converges under
  concurrent raises, survives restart, and turns every older artifact into a
  miss with no payload; a put that raced a raise is never served. A quarantined
  or mis-keyed floor record fails closed. Context and payload are copied to
  plain data before use. Internal modules only; no public tool.

- **Insufficient-history handling (internal, G7.5)**: `requireFeatureCoverage`
  turns the G7.4 feature verdict into typed errors. A claim the binding's
  continuity cannot support, such as a dead-symbol claim from a docs-only or
  gapped binding, returns `INSUFFICIENT_HISTORY_COVERAGE` naming the spatial
  and temporal shortfalls; ambiguous bindings return
  `HISTORY_BINDING_AMBIGUOUS` with candidates and are never merged; unavailable
  or corrupt history returns `HISTORY_UNAVAILABLE` or `HISTORY_CORRUPT`; no
  binding returns `WORKSPACE_TRACKING_REQUIRED`. A sufficient paused binding
  stays answerable and stale. Errors are fresh plain-data projections. Internal
  modules only; no public tool.

- **Specialized-command enforcement (internal, G5.7)**:
  `createOperationCommitEngine` is the one commit path for specialized
  mutation commands. A call is exactly `{ planId, approvalToken }`; a missing
  plan or token refuses `PLANLESS_MUTATION`, and an unknown, inherited,
  non-string or accessor field refuses `MALFORMED_REQUEST`, all before any
  executor runs. `submitPlan` stores a reviewed plan by ID from a deep plain
  copy with its digest and ID re-derived. `commitSpecialized` maps a tool name
  (`workspace_track`, `workspace_prune`, `workspace_purge_history`,
  `workspace_forget`, `workspace_relink`, `workspace_include`,
  `workspace_exclude`) to one operation kind and otherwise runs the same code
  as `commit`; a plan of another kind refuses. The approval token is consumed
  once per plan, recorded in a claim, and the executor runs under a key derived
  from the plan ID, so a retry or a restart replays instead of repeating. An
  operation kind with no registered executor refuses `NO_EXECUTOR` with no
  fallback mutation path. A quarantined plan or claim, or one whose IDs do not
  match its key, fails closed. The G5.6 pruner is wrapped as the `prune`
  executor and now stamps its plans with an approval scope and audience so a
  host token can bind to them. Internal modules only; no public tool.

- **Replacement detection (internal, G8.6)**: `createReplacementDetector`
  compares a workspace's recorded incarnation evidence with what a caller
  observes at the location and persists a confirmed, suspect, replaced or
  unknown posture. Only a fingerprint mismatch is strong enough to say
  `replaced` (reported as `WORKSPACE_REPLACED`); conflicting evidence is
  `suspect`; missing or absent evidence is `unknown`. Only `confirmed` allows
  durable cache or history attachment. Detection never raises trust, so
  `suspect` and `replaced` stay put until an explicit reset or relink, and
  concurrent detectors converge on the most cautious posture. A missing or
  quarantined record blocks attachment and writes nothing. Observed evidence is
  copied once as plain data and refuses unknown, inherited, accessor and
  non-string fields. Internal modules only; no public tool.

- **Historical rename boundaries (internal, G7.6)**: `truncateLineage` cuts a
  rename or copy lineage at the first path that is not provably inside both
  the request view and the binding's tracking scope, or that the current deny
  policy refuses. Older segments are dropped even if visible again, so a hidden
  hop is never bridged. The result is only the visible segments and a
  `complete` or `partial` timeline: no hidden path, reason or omitted count.
  Inputs are snapshotted as plain data (accessor, inherited, unknown and
  non-string fields refused). Internal module only; tool adapters are G7.8.

- **Session-bound maintenance (internal, G6.6)**: a history binding
  registered `session-bound` is updated only while one authorized session
  holds it. `createSessionMaintenance` opens a session (one live session per
  binding; a different live session is refused, the same one renews), closes
  it, and applies history updates only for the open, unexpired session, with
  the authorization decided by compare-and-set on the session record so a
  concurrent close wins. No session, a closed, expired or different session,
  or a `durable-grant` registration refuses the update and leaves history
  frozen but readable. Session, registration and binding records fail closed
  on quarantine and must match their key. Internal modules only; no public
  tool.

- **Balanced hook mode (internal, G10.3)**: the policy-decision API gains a
  `balanced` guidance mode. When governance projects a read to an outline
  (line, session-depth or budget cap), guidance now blocks it
  (`action: "block"`, `blockedBy: "guidance"`) because `safe_read` is the safe
  alternative. Cheap reads stay native, refusals stay with governance (guidance
  only reminds), and authorization denial still comes first. `off` and
  `advisory` never block. `throttleGuidance` never throttles or caps a block
  and never reads state for it (`BLOCKING`), so a store failure cannot turn a
  block into an allow. This is a decision for instrumented clients, not
  OS-level enforcement. The hooks are not wired to it yet. Internal module only.

- **Advisory reminder throttle (internal, G10.2)**: `createAdvisoryThrottle`
  rate-limits G10.1 advisory guidance. An eligible outline or refusal reminds
  once per session and governance reason, up to a per-session cap (default 5),
  and the limit survives a restart because it lives in a managed record.
  Concurrent callers get exactly one reminder. A quarantined state record
  suppresses reminders (`STATE_QUARANTINED`) and is never recreated; other
  state failures suppress them too (`STATE_UNAVAILABLE`). Nothing in advisory
  mode blocks a read. The hooks are not wired to it yet. Internal module only.

- **Indexer role at host admission (internal, B1' T12)**: `HostSupervisor`
  now launches every native host as the indexer itself and splits the two
  origins in front of the one connection. `request` is the session path and
  forwards only `hello` and `status`; any other kind, `submit` included, and
  any inherited or non-string kind is refused `unauthorized` without reaching
  the host. `indexerRequest` is the daemon's committed-history indexer path and
  the only way a base-worldline `submit` is admitted. The role comes from the
  connection origin, never from a request field. The session path validates and
  forwards one frozen snapshot of the request's own data properties and refuses
  accessor properties, so a stateful getter cannot change an admitted kind.
  Internal modules only; no public tool.

- **Exact cache prune (internal, G5.6)**: `createCachePruner` plans a prune of
  incarnation cache artifacts without deleting anything, then commits the
  reviewed plan through the mutation journal so the commit deletes exactly the
  reviewed set. A target that vanished or changed generation, a moved fence, an
  expired plan or a plan that is not a well-formed prune refuses with no
  deletion, and an artifact created after planning is never deleted. A retried
  commit replays the stored result, concurrent commits of one key delete once,
  and a restart mid-commit rolls forward to the reviewed set, aborts, or
  quarantines. Quarantined artifacts and a quarantined fence fail closed.
  `artifactPath` and `storedGuard` are now exported from the incarnation
  cache. Not wired to a tool or CLI yet.
- **Portable attachment validation (internal, G9.6)**: `createRepoLocalAttachService`
  treats a clone's `.graft/manifest.json` as a claim. `attach` writes the local
  binding record only after the operator-confirmed store ID equals the
  manifest's, this checkout's incarnation is `confirmed` for the same real root,
  and the provider store passes the G9.1 stable walk (no symlinks, special
  files or hard links, unchanged during the read); a SHA-256 content digest is
  returned as evidence. The binding ID comes from the validated manifest, never
  from the caller. Authorization is `workspace-manage-history` / `relink`,
  checked before the store is read and again before any refusal that reveals
  store state. Input is copied once as null-prototype plain data (unknown,
  inherited, accessor and own `__proto__` fields are refused); results are
  fresh named-field projections. `validate` runs the same checks with no write
  and no quarantine. The manifest, incarnation and digest are re-checked before
  and after the write; a change is reported as a refusal and the inert record
  is not reported as attached. Not wired to a tool or CLI yet.
- **Repo-local initialize and bind (internal, G9.5)**: `createRepoLocalInitService`
  turns an approved G9.4 repo-local plan into a portable `.graft/manifest.json`
  (store ID and provider only, no workspace ID or host path), the provider
  directory, and a local binding record, as one journaled, idempotent
  operation. It checks the plan's exact write targets, then a live
  `workspace-mutate-target` grant, before writing anything. The manifest is
  published exclusively (a rival initializer cannot overwrite it), a different
  or malformed manifest is never adopted, symlinked or foreign-owned target
  directories are refused, and the binding record is written last so a crash
  leaves a retryable state that `reconcile` resolves. Binding records are
  read by key, fail closed on quarantine, and must match their key. Internal
  module only; no public tool.

- **Current-snapshot map through a workspace view (internal, G3.7)**:
  `mapThroughWorkspaceView` maps a directory beneath a `workspace-read` view
  with the gates of the routed `safe_read` (view scope, grant binding,
  incarnation checked before and after) and a receipt under rule
  `workspace-routed-map`. Directories are enumerated through the opened root by
  the new optional `BeneathRootOpener.listBeneath`, implemented race-safely on
  Linux and macOS; each directory carries a watermark over its identity and
  entries, and every directory is enumerated again after the walk so a change
  during it is reported as `unstable` rather than as a coherent snapshot.
  Symlinks and special entries are skipped, never read; depth, entry and file
  bounds report `truncated`. Nothing is cached or written to the target. The
  result is marked `current-snapshot`; the durable cache stays with G4.
  Internal modules only; no public tool.

- **Workspace-routed `file_outline` (internal, G3.6)**:
  `outlineThroughWorkspaceView` returns the parser outline of one file beneath
  a `workspace-read` view with the gates of the routed `safe_read` (view scope,
  grant binding, incarnation checked before and after) and a receipt under rule
  `workspace-routed-outline`. The file is observed through the opened root, the
  same bytes drive policy, decoding, outline and basis digest, and a second
  observation must match: a rewritten or vanished file is reported `unstable`
  with no symbols and no basis. Output is a fresh plain-data projection behind
  a strict closed guard. Nothing is cached or written to the target; the
  durable cache stays with G4. Internal modules only; no public tool.

- **Pause and resume (internal, G6.8)**: `createPauseResumeService` pauses a
  managed history binding at any time and keeps its history readable and
  frozen with the stored watermark. `resume` runs through the mutation journal
  and needs a current `track` plan that cites the binding and the record
  generation it was built against, an intact maintenance registration, and
  valid consent at the moment of resume (re-fenced after the write). A pause or
  update after the plan was built makes it stale, and a pause that lands before
  the binding write wins. `HistoryBindingService.resume` takes an optional
  `expectedGeneration` fence, and startup reconcile now recognizes resume
  operations. Internal modules only; no public tool or CLI yet.

- **History availability and corruption posture (internal, G6.9)**: a history
  binding record that breaks the binding model is now moved aside to a
  quarantine copy on read, and binding reads and creates fail closed on a
  quarantine sibling, so a quarantined binding reads as quarantined (never as
  "tracking required") and its ID cannot be re-activated, across restarts.
  New `markReadable` recovers `unavailable` to `readable` without touching
  lifecycle and refuses corruption; new `assess` applies a store health probe
  (a throwing or unknown probe counts as `unavailable`, and a probe never
  recovers a corrupt binding). Binding selection now returns
  `HISTORY_CORRUPT` for corrupt and quarantined bindings and keeps
  `HISTORY_UNAVAILABLE` for unavailable ones, and rejects inherited request
  fields. Internal modules only; no public tool.

- **Repo-local track plan (internal, G9.4)**: `buildRepoLocalTrackPlan` plans
  repo-local portable history. It accepts only a scope the G9.3 guard proves is
  the full worktree, requires a closed explicit consent object, and lists the
  exact paths it would write (`.graft/manifest.json`,
  `.graft/history/<binding>/provider`, and the managed binding record) with
  `targetRepoMutation` true. Its approval scope is `enable_repo_local_history`,
  so a managed tracking approval does not match. `authorizeRepoLocalTrackPlan`
  requires a live grant holding `workspace-mutate-target` for the plan's
  workspace. `buildTrackPlan` still refuses repo-local storage. Internal
  modules only; nothing creates the manifest or binding yet (G9.5).

- **Cache policy backend (internal, G4.3)**: a workspace's
  `retention.cachePolicy` now decides durable derived caching through
  `createPolicyCache`. `derived-content` stores outlines, documents and maps;
  `metadata-only` and `no-store` write and serve nothing, including artifacts
  stored earlier under a wider policy. An unregistered workspace or an unknown
  policy resolves to `no-store`, a quarantined metadata record is reported
  rather than defaulted, and an artifact with a sensitive input (`.env`,
  `.pem`, `.key`, `credentials.*`) is never stored or served under any policy.
  Raw reads have no cache kind and are never cached.
- **Feature coverage requirements (internal, G7.4)**: every history feature
  (`dead-symbol`, `never-referenced`, `structural-churn`, `symbol-history`,
  `file-history`) declares the spatial and temporal coverage it needs.
  `assessFeature` derives the claims from the feature, runs the G7.2/G7.3
  assessment and reports `requirement`, `satisfied` and `shortfalls`. A
  docs-only binding never satisfies a repository-wide dead-symbol claim;
  gapped, unknown or late-starting coverage fails a complete temporal need; a
  paused binding is judged from its frozen coverage and stays `stale`;
  ambiguous bindings are never merged. Unknown features and fields are
  refused. Internal module only; the `INSUFFICIENT_HISTORY_COVERAGE` error is
  G7.5.

- **Migration completion (internal, G8.9)**: the managed store format is now
  major 2. The real v1 to v2 step stamps `store/identity.json` with the
  identity version workspace IDs were derived with; fresh stores are stamped
  before their marker is written, and opening with an identity version that is
  missing, newer or older refuses without changing anything.
  `rollbackManagedStore` reverts the last journaled step (restoring backed-up
  records, removing records the step created via the new compare-and-set
  `RecordStore.remove`, and moving the marker back); opening then refuses to
  migrate forward again until `resumeAfterRollback` is passed.
  `planIdentityRebind` plans identity-version moves and holds collisions and
  occupied targets instead of merging workspaces. Internal modules only; no
  public tool or CLI and no command applies a rebind yet.

- **Incarnation-partitioned durable cache layout (internal, G4.2)**:
  `createIncarnationCache` stores derived artifacts under
  `workspaces/<workspace-id>/incarnations/<incarnation-id>/cache/<kind>/` and
  checks the G4.1 envelope against the caller's context on every read and
  write. Only a `confirmed` incarnation attaches, so a same-path replacement
  starts empty and a docs-only view gets a miss for a source-wide artifact. A
  quarantined artifact fails closed. No tool serves this cache yet.

- **Transactional activation (G6.5, internal)**: one idempotent call
  initializes the managed provider store, grants the consent authority,
  registers maintenance and creates the history binding, run inside the
  mutation journal with the binding record as the fence. The binding is
  written last, so it never exists without an initialized store, a granted
  authority and a maintenance registration. Retries replay, concurrent callers
  produce one binding, and a restart reconciles a prepared activation by
  whether the binding exists (quarantining an unreadable one). Quarantined
  binding or maintenance records fail closed. Maintenance registrations are a
  new strict record; they are inert unless the binding is active, so pause,
  expiry and revocation stop maintenance. The maintenance runner is G6.6/G6.7;
  there is no public tool yet.

- **Workspace-routed `safe_read` (internal, G3.3)**: a holder of a
  `workspace-read` capability on a view can read a workspace-relative path
  through `safeReadThroughWorkspaceView`. The workspace comes from the view,
  never the caller; the read goes through the opened root bound to that
  workspace for the grant, and the path must be provably inside the view scope.
  The result carries a view receipt that also names the incarnation. A replaced,
  quarantined, corrupt or unregistered workspace or incarnation refuses before
  any byte is read, and an incarnation that changes during the read discards the
  result. Suspect and unknown incarnations serve the read (it attaches nothing
  durable) and say so in the receipt. `ReceiptIssuer.forView` accepts a
  `grantRoot` so a multi-root grant can name the root a view sits under.
  Neither target gains a `.graft` directory. See
  `docs/design/SURFACE_g3-3-workspace-routed-safe-read.md`.

- **Temporal coverage for history answers (G7.3)**: the selection assessor now
  reports `temporalCompleteness` (`complete`, `partial`, `insufficient`,
  `unknown`) and the selected binding's `coverage` (basis, from, through,
  continuity), independently of `scopeCompleteness`. Only continuous coverage
  can be complete; a gap gives at most `partial`, unknown continuity gives
  `unknown`, and points that cannot be ordered are never reported complete.
  A `temporal` request (`windowed` or `full-history`, default `full-history`)
  selects the claim. Internal module only; the
  `INSUFFICIENT_HISTORY_COVERAGE` error is G7.5.

- **Full-worktree scope enforcement for repo-local bindings (internal, G9.3)**:
  `checkRepoLocalBindingScope` accepts a repo-local history binding only when
  its scope is proven equivalent to the whole worktree. A sub-root, any exclude
  rule, a non-prefix glob and any scope the G2.4 algebra cannot prove are
  refused (`PARTIAL_SCOPE`); a malformed scope is refused `INVALID_SCOPE` with
  the G2.3 reason; an unknown field or non-string binding ID is
  `INVALID_BINDING`. Graft-managed bindings are unaffected. Nothing creates
  repo-local bindings yet; G9.4 must call this guard.

- **Durable occurrence for each host operation (internal, B1' T6)**: the
  native host records every submit as the generated `recordOccurrence`
  mutation. The occurrence binding (registration, context, operation, basis,
  input digest) travels in the intent that Echo appends to the namespace WAL, so
  `admitted` is sent only after the WAL acknowledged it and `committed` only
  after the scheduler applied it; the tick writes the occurrence node with the
  effect. `--wal-dir` selects a filesystem WAL (default: in memory). Reusing an
  occurrence with a different binding is refused `occurrence-conflict`, and
  `status` returns the latest stage. Rebuilding the status index from the WAL
  after a restart is T7; nothing in Graft submits mutations yet.

- **Consent authority records (G5.5)**: a binding is backed by a
  binding-authoritative consent record, separate from optional audit receipts.
  Revoking the authority pauses every binding that cites it with the new pause
  reason `consent-revoked`; `activate` and `resume` re-check consent after the
  binding write, so a concurrent revoke cannot leave a binding active.
  `reconcile` repairs a crash between revoke and pause, `checkPrunable` refuses
  while a binding cites the record, and `residualRecords` discloses audit
  receipts, including unreadable ones. Internal module only; no public tool or
  wiring yet (#143).

- **Daemon-owned host per repository (internal, B1' T9)**: `HostSupervisor`
  (`src/daemon/host-supervisor.ts`) runs one `graft-echo-host` process per T8
  registration, routes requests to the host of their registration (aliases and
  linked worktrees included), and stops the hosts with the daemon. A second
  daemon on an owned registration refuses with `HostOwnedError`; a daemon killed
  without cleanup leaves no live host because the host exits when its stdin
  closes. A host whose `hello` identity differs from the expected one is killed
  and refused with `protocol-mismatch`. Nothing in the daemon calls it yet, and the WAL lease proof is T10.

- **Generated package registration (internal, B1' T4)**: the native host links
  Echo `d1701c13`, installs a Wesley-generated package through
  `TrustedRuntimeHost::register_contract_package` at startup (the only use of
  `native_rule_bootstrap`, in `package.rs`), and reports the package identity
  in `hello`. `scripts/generate-echo-host-package.ts --reproduce` regenerates
  from two clean builds of the pinned generator and requires identical bytes.
  A package that fails verification stops the host before any frame. The
  structural schema itself does not lower at this pin, so T4 installs a small
  host package with no operations.

- **Native host skeleton (internal, B1' T3)**: `native/graft-echo-host`, a Rust
  binary that speaks `graft-echo-host/1` over stdin and stdout and passes the
  framing, envelope, limits, occurrence, stage, compatibility, diagnostics and
  authorization groups of the shared conformance suite through a process
  transport. It reports its binary identity and the Echo pin `d1701c13`, owns
  no history, and nothing in Graft starts it. The crash-recovery, ownership and
  corruption groups stay pending (T7, T10).

- **Host conformance suite and fake host (internal, B1' T2)**: a shared
  `graft-echo-host/1` conformance suite (`test/support/echo-host/`) drives a
  `HostTransport` interface, and a TypeScript fake host passes the framing,
  envelope, limits, occurrence, stage, compatibility, diagnostics and
  authorization groups. Crash-recovery, ownership and corruption cases are
  registered and skipped for the fake. Test-only; no shipped path uses it.

- **Durable repository registry (internal, B1' T8)**: `RepositoryRegistry`
  in `src/daemon/repository-registry.ts` maps each repository to exactly one
  storage namespace, keyed by a registration id kept in the git common
  directory rather than by path. Symlink aliases, subdirectories and linked
  worktrees share a namespace, a relocated repository keeps it, independent
  clones get separate ones, and a copied repository is refused. The registry
  file `repository-registry.json` lives in the daemon state directory, is
  written atomically under a lock, and a corrupt file fails closed. Unused by
  host lifecycle (T9).

- **Graft Echo host protocol v1 schema (internal, B1' T1)**: JSON Schema
  2020-12 (`schemas/graft-echo-host.v1.schema.json`) and JSON Lines vectors
  for `graft-echo-host/1`: the envelope, `hello` limits, response stages, and
  the closed refusal codes. No runtime code reads them yet.
- **Hardened repo-local reader (internal, G9.1)**: the repo-local store
  preflight now walks the whole store and refuses any symlink or special file
  (for example a symlinked `packed-refs`, `index`, `logs`, `objects/pack` or
  commit-graph, or a FIFO), any hard-linked file, and any store beyond entry,
  depth and file-size bounds. `withStableRepoLocalStore` discards a read when
  the store, any parent below a caller-named trusted root, or that root itself
  changed between the preflight and the end of the read, and waits out one
  second of timestamp granularity before running Git. It refuses a trusted
  root that is a symlink, refuses store timestamps more than a second in the
  future, and bounds the wait. Callers should pass `<repo>/.graft` as the
  trusted root. `src/git/repo-local-reader.ts`
  validates refs, object IDs, types and sizes, tree entry names and modes, and
  bounds tree walks. No production caller uses it yet.

- **Ambyte projection names**: `AmbyteProjectionProvider`, `AmbyteProjectionError`,
  `createAmbyteCliProjectionProvider`, the `Ambyte*Projection*` types, the
  `ambyteProjector` option, and `StructuredBuffer.ambyteProjection()`. Every
  `Edict*` name, `edictProjector`, and `edictProjection()` stays exported as a
  `@deprecated` alias of the same function, class, or type (identical values),
  for at least one minor release. `ambyteProjector` wins when both options are
  given. `AmbyteProjectionError.name` stays `"EdictProjectionError"` while the
  deprecated aliases exist, so code matching on `err.name` keeps working; it
  will change when the aliases are removed. Format identifiers (`.edict`, `language: "edict"`, registry `kind: "edict"`) are
  unchanged. (#280)
- **Scope normalization**: `normalizeScopeDescriptor` returns one canonical
  scope form or a stable rejection. The root's 4096-byte limit applies to its
  canonical form, and C1 controls, bidi override/isolate characters and U+FEFF
  are rejected.
- **Converter sandbox interface (internal, G11.1)**: a `ConverterSandbox` port
  runs a document converter on untrusted bytes with no network, no
  subprocesses, no exec of other programs, no system service lookups, writes confined to a private scratch directory, a fixed
  environment, and time, output and sampled-memory limits. The macOS adapter
  enforces network, subprocess, exec, service-lookup and write denial with a kernel sandbox profile;
  every other platform is refused rather than run without network isolation.
  PDFs carrying active-content names (`/JavaScript`, `/Launch`,
  `/EmbeddedFile`, `/OpenAction` and others, including `#xx`-escaped forms)
  are refused before conversion. No converter or public surface ships yet.

- **Daemon protocol negotiation (G12.1)**: `/healthz` advertises a daemon
  `protocol` version (`major.minor`); the stdio bridge verifies it before
  bridging and refuses an incompatible or pre-negotiation daemon with a clear
  error instead of silently falling back. `graft protocol-version` prints the
  client protocol version. After upgrading, restart your daemon: a daemon
  started by an older Graft does not advertise a protocol and is refused by the
  bridge; `graft daemon status` reports it as legacy with restart guidance.
- **Daemon session reaper**: `DaemonSessionHost` tracks inactivity on MCP sessions
  and reaps idle sessions exceeding `sessionInactivityTtlMs` (default 30 min) on a
  background sweep. Each concurrent request holds an independent activity
  reference until settlement, preventing one completed request from exposing a
  still-active session to eviction. Reaping closes HTTP transports, revokes
  registrations in `DaemonControlPlane`, and purges session scratch directories.
  Daemon startup now claims exclusive ownership of its daemon root and removes eligible
  prior-process session directories before accepting requests. A prior-process
  directory that startup cannot inspect or remove does not refuse startup: it is
  logged once as `DAEMON_STARTUP_SESSION_CLEANUP_DEFERRED` with structured
  cleanup failures and retried by every later sweep. Manual sweeps
  report retired sessions, live-directory removals, orphan removals, and cleanup
  failures separately; failed current-process directory cleanup remains
  discoverable and retryable by later sweeps. The process-local elapsed-time
  clock rejects non-finite, negative, and regressing samples with a structured
  failed-sweep result instead of expiring sessions or silently doing no work.
  The manual sweep method is a required daemon capability rather than an
  optional interface member. Each structured cleanup failure carries the stable
  `causeCode` of its underlying error, such as `DAEMON_QUARANTINE_ENTRY_CHANGED`
  or `EACCES`, so consumers never match message text. Structured cleanup
  failures mark only operations
  that a later sweep actually retries. Protocol and fallback transport-close
  failures plus permanently unsafe live-session and orphan paths are reported
  as non-retryable, even when a failed restore from quarantine wraps the
  refusal in an AggregateError, while a transient sessions-root identity refusal remains
  retryable after the exact parked root is restored. Pending initialization
  directories are reserved from orphan discovery until their construction
  commits or finishes rolling back. Sweeps are single-flight, shutdown fences
  new commits and waits admitted construction plus any active sweep, and the
  sweep capability rejects calls after daemon-root ownership is released.
  Failed construction rollback preserves every control-plane, protocol,
  fallback transport, and directory-cleanup error with the primary failure.
  Session-directory removal and orphan sweeps take the daemon's retained
  sessions-root authority and refuse, with `UNSAFE_DAEMON_SESSIONS_ROOT`, when the
  root now at that path is not the retained directory (same path, different
  device or inode), so a replaced root is never swept.
  Orphan scans report preserved unknown, malformed, non-directory, and link
  entries with stable reason codes instead of silently treating them as clean.
  A rejected request-start or request-settlement clock sample is retained until
  trusted activity supersedes it, forcing a valid sweep to report and rebase it
  before any affected session can become eligible. Each valid sweep reports and
  rebases at most one retained clock failure, so concurrent failures remain
  individually observable on later sweeps instead of being silently cleared.
  A sweep rechecks that retained-failure state immediately before each terminal
  transition, so a bad request sample arriving while earlier cleanup awaits
  cannot retire the affected session from a stale idle epoch.
  Generic-Unix daemon ownership now combines the kernel-reported start second
  with a random 128-bit process-title witness in one process snapshot, then
  persists only its SHA-256 digest. Rapid PID reuse within the same second can
  no longer make an unrelated replacement process look like the recorded owner.
  Session IDs remain reserved from orphan discovery while their shared terminal
  cleanup promise is still settling, preventing concurrent scratch deletion.
  Scheduled reaping coalesces timer ticks while a sweep is in flight, bounding
  pending callbacks and emitting each structured sweep diagnostic once.
  Startup verifies exclusive daemon-root authority before preparing the socket
  path and releases that claim if later startup work fails.
  Failed session construction closes a transport acquired before MCP connection
  directly instead of assuming an unconnected protocol server owns it.
  Transport-triggered session termination emits its otherwise-unclaimed cleanup
  failures once instead of discarding the structured terminal result.
  Daemon shutdown tracks and awaits transport-triggered termination already in
  flight before advancing to resource teardown or releasing root ownership.
  A termination already owned by an in-flight sweep contributes its cleanup
  failures through that sweep only, preventing duplicate shutdown diagnostics.
  Session construction builds each directory under `.graft-staging-<session>`
  and publishes it under its UUID by rename only after its ownership marker is
  written and synced, so a crash can no longer leave an unmarked UUID directory
  that a custom endpoint preserves forever. Startup and every sweep remove an
  abandoned staging directory holding only marker files and preserve any other
  with a `STAGING_*` reason.
  Session construction admitted after an orphan scan starts extends that scan's
  protected-ID set before creating scratch state, closing the inverse-order race.
  Startup and every orphan scan reject a symbolic-link or non-directory
  sessions root before permission repair, enumeration, or recursive cleanup can
  touch its target. Only startup may create a missing sessions root; runtime
  scans and live cleanup report a lost root instead of silently replacing it
  with a new empty directory. Each scan retains the original root handle and revalidates
  its exact device/inode identity after enumeration and immediately before
  candidate inspection and removal, refusing mid-scan path replacement.
  Live-session terminal cleanup uses the same pinned root identity boundary, so
  a replaced `sessions` path cannot redirect deletion to an external same-ID
  directory. Each validated live-session child is moved to a private quarantine
  name under that pinned root and its device/inode identity is rechecked against
  the open validated directory before recursive removal; a post-validation
  replacement is restored and refused rather than deleted.
  If the sessions root itself is renamed after a live or orphan child enters
  quarantine, cleanup locates the exact pinned root by device/inode among the
  daemon root's direct children and restores the UUID child before reporting the
  root-identity refusal, leaving no undiscoverable quarantine residue.
  Session construction also captures the live directory's device/inode identity
  before publishing the session and retains that witness until terminal cleanup.
  A different real directory installed at the UUID path before cleanup begins is
  refused rather than adopted and deleted as the live session's scratch state.
  Orphan discovery carries the inspected child device/inode identity through an
  unpredictable quarantine rename before recursive removal. If the UUID path
  was replaced after marker inspection, cleanup restores and refuses the moved
  replacement while preserving the originally inspected directory at its
  displaced location.
  Legacy orphan discovery now accepts only the exact version-4 UUID form Graft
  generated; other UUID-shaped names are preserved and reported as unknown.
  A custom-endpoint daemon now refuses startup while the legacy default
  endpoint is live, before claiming ownership or scanning legacy session state.
  Default-endpoint startup binds its socket before legacy orphan cleanup and
  returns HTTP 503 until initialization completes, preventing a late legacy
  daemon from creating live state inside the cleanup window.
  Custom-endpoint startup and periodic sweeps also preserve unmarked legacy
  UUID directories unconditionally, closing the later-listener race while
  retaining cleanup of marker-owned orphan state.
  Stale-owner takeover and release now validate the exact record they moved and
  restore a concurrently published successor before refusing ownership.
  Owner publication, validation, quarantine, and restoration now share one
  process-birth-checked filesystem claim. Deterministic stale-claim tombstones
  prevent a delayed reclaimer from moving a newer claim through the same ABA
  window. Tombstones no longer accumulate: each later claim removes
  tombstones older than a 60-second grace period, which exceeds the 5-second
  acquisition deadline a reclaimer now checks immediately before its takeover
  rename. The recovery time is stamped before that rename, so a crash right
  after it cannot leave a tombstone that is collected at once. Each claim also
  removes `.released-*` claim directories left by a holder that
  died mid-release. Only exact generated names are considered, links are never
  followed, and anything other than a lone claim record is left in place. If temporary claim release fails after owner publication, acquisition
  rolls back the exact owner record and retries cleanup of the same released
  claim tombstone before propagating the failure, so an immediate retry is not
  blocked by unreachable authority.
  Every claim-acquisition retry path now shares the same deadline and retry
  delay, so vanished claims, stale-rename races, and existing tombstones cannot
  bypass the timeout in a CPU spin.
  Signal-triggered shutdown now consumes and reports aggregate cleanup failure
  and selects a nonzero exit status instead of leaking an unhandled rejection.
  Daemon-root claims now publish a flushed, complete candidate inode through an
  exclusive hard link, preventing crash-truncated canonical owner records.
  Root-owner liveness now records and verifies a process-birth witness, so PID
  reuse cannot indefinitely pin a dead daemon while concurrent startup remains
  protected before its endpoint binds. Open, pending, and terminating session
  identities are reserved against reuse, and a late callback from a retired
  transport cannot revoke a newer session that legitimately reuses its ID.
  Every retirement cause, including a new session whose initial request
  rejects, releases the session's WARP resident leases; a release failure is
  reported as the non-retryable cleanup failure `SESSION_WARP_RELEASE_FAILED`.
  An initialize request that finishes after shutdown stops admission receives
  JSON-RPC error `-32000`. An invalid `GRAFT_WARP_MAX_RESIDENTS` rejects
  daemon startup before it creates the daemon root, claims ownership, or binds
  the socket. An orphan removal refused because the inspected directory was
  replaced is reported with `retryable: false`, because no later sweep retries
  deletion of the displaced inode. A startup refused because another live
  daemon owns the root no longer creates or re-permissions that root's
  `sessions` directory; the sessions root is prepared only after the exclusive
  claim. When session construction fails before its staged directory is
  published, rollback removes the `.graft-staging-<session>` directory if it
  holds nothing but ownership-marker files; a crash in that window leaves only
  staging residue that the next scan removes, never an unmarked UUID directory.
  When publication fails after its rename has landed, rollback removes the
  UUID directory if it is still the one construction staged, and reports a
  failed removal as a rollback failure.
  An orphan candidate that cannot be inspected, for example because its
  ownership marker cannot be read, is reported as that candidate's failure
  and the scan continues with the remaining candidates. Session-directory and
  sessions-root identities (`DaemonSessionDirectoryIdentity`,
  `DaemonSessionsRootAuthority`) now carry `device` and `inode` as `bigint`
  read from bigint stats, so identifiers beyond the safe-integer range cannot
  round into a false identity match. Scheduled sweeps log preserved entries
  only when the preserved set changes, instead of repeating an unchanged set
  every interval. A session under construction is registered with the control
  plane, and so counted by health, before its MCP connection; it joins the
  session map only after connection succeeds. Session construction now waits
  for the session-start runtime log write (new `GraftServer.whenSessionStarted()`,
  which never rejects), so that write can no longer land after initialize
  returns and recreate a moved sessions root through its recursive `mkdir`.
  Quarantined session directories are no longer deleted with one recursive
  `fs.rm` by path. Live-session removal and orphan cleanup share a guarded walk
  that lstat-checks the pinned sessions root, every ancestor, and each entry by
  device/inode and type before removing it, unlinks symbolic links without
  following them, removes directories bottom-up with `rmdir`, and removes the
  ownership marker last. An entry replaced after enumeration is refused with
  `DAEMON_QUARANTINE_ENTRY_CHANGED` and the rest stays in quarantine. Node has
  no delete-by-inode API, so a window remains between each check and its
  deletion; using it needs a same-user process acting inside the private 0700
  sessions root, which can already delete that user's files.
  A quarantine stranded by a crash or a refused removal is no longer preserved
  forever as `UNKNOWN_ENTRY_NAME`: startup and every sweep recognise the exact
  generated `.graft-removing-<session>-<uuid>` name, skip a session still
  protected in this process, and finish the removal with the guarded walk when
  the entry is a real directory with a valid ownership marker for that session.
  Anything else is preserved with a `QUARANTINE_*` reason (link, non-directory,
  unmarked, or unsafe, unreadable, or malformed marker) and left untouched.
- **First-call daemon workspace opening**: routed repository tools now treat a
  non-empty explicit `cwd` as bounded opening intent. Graft resolves its exact
  containing Git worktree, persists the default authorization when needed,
  records it in the session's opened-workspace list, and runs the call without
  changing the active binding. `workspace_open` remains the activation and
  capability-configuration surface.
- **Configurable WARP graph root**: the semver-public
  `CreateGraftServerOptions` and `StartDaemonServerOptions` accept an additive
  `graphRoot` field. The default is `<graft root>/graphs`, derived from
  `GRAFT_ROOT_PATH` (from the options' `env` when one is passed) and so still
  `~/.graft/graphs` while that is unset; Graft does not read `HOME` for it.
  A root reached through a symlink is resolved to its real path where it is
  first read (server, daemon, pool, monitor runtime, CLI); later steps refuse a
  root that is not already real, and a symlink anywhere inside storage. Blank
  and source-overlapping roots fail before storage mutation.
- **`GRAFT_ROOT_PATH`**: Graft's per-user root, `~/.graft` by default, can be set
  to any absolute path. The daemon's default root and its Windows pipe name
  derive from it (from the `env` passed to `startDaemonServer`, when one is),
  and it is the only place Graft reads the home directory. A
  relative value is refused, and so on Windows is one without a drive or UNC
  share, such as `\graft`. The test suite sets it to a temporary directory,
  and a test fails if the per-user defaults resolve anywhere else.
- **Read-only daemon inspection**: `graft daemon inspect` and the typed
  `inspectDaemon` API capture bounded current session/workspace relationships,
  admitted job routes, parent-known workers, monitor records, loaded process
  identity, and separate lifetime counters. A dedicated same-user socket route
  performs no MCP initialization, workspace discovery, graph opens, indexing,
  workload touches, or work admission. Exact ID filters and text/JSON output
  preserve partial/unavailable evidence; capture age never claims source
  freshness. Older daemons return unsupported without startup or fallback.
  The existing `daemon status` contract is unchanged. Navigation, polling,
  retained failure history, and index-coverage measurement remain separate work.
- **Inspection validator invariants**: the observation schema rejects a session
  whose `reportedClient` payload contradicts `reportedClientAvailability`
  (`null` with `available`, or a client object with `not_retained`), and a
  `truncated` collection whose known `matchingTotal` does not exceed `returned`.
  It also rejects a job whose `startedAt` contradicts its `state`: a `queued`
  job with a start time, or a `running` job without one.
- **Inspection scope check**: the inspection client returns
  `observation_failed` with reason `INSPECTION_SCOPE_MISMATCH` when a
  well-formed observation's `scope.filter` does not echo the requested
  `sessionId`, `workspaceId`, `repoId` and `limit` exactly, so rows captured
  under another selector are never reported as the answer to this one.

### Security

- **Release security gate clear again (#555)**: `pnpm security:check` reported one
  critical and 27 high advisories on `main`, published since the last bump.
  `pnpm.overrides` now pins `tar` 8.1.5 (reached through git-warp's roaring and
  node-pre-gyp install path), `cross-spawn` 7.1.2 (through eslint), `body-parser`
  2.4.0 (through the MCP SDK) and `zod` 4.6.7 for every dependent, including
  git-warp and git-cas, which declare a 3.x range that has no patched release.
  These overrides apply to this repository's own install and CI only; pnpm does
  not apply them to people who install the published package, who still receive
  git-warp's zod 3.x and roaring's tar 7.x (graft's own `zod` dependency does
  move to 4.6.7). The full test suite passes with these versions; the gate itself
  is unchanged. One known effect of zod 4 in this tree: `@git-stunts/plumbing`
  builds some validation errors from `ZodError.errors`, which zod 4 removed, so
  invalid input to its value objects throws a `TypeError`; Graft never calls them.
  The consumer-side exposure and that incompatibility are tracked in #557.

- **Dependency advisories cleared**: `@modelcontextprotocol/sdk` is raised to
  `^1.32.0` (resolving 1.32.1) and `vite` to `8.1.6`, and the transitive pins in
  `pnpm.overrides` move to the first releases clear of every open advisory:
  `hono` 4.13.11, `ip-address` 10.7.4, `fast-uri` 3.1.8, `brace-expansion`
  5.0.12 and `qs` 6.16.0. `proxy-addr` (2.0.8), `source-map-js` (1.2.2) and
  `@humanfs/node` (0.16.8) are updated in the lockfile within their parents'
  ranges, and `vitest` is floored at `^5.0.3` for the patched `@vitest/mocker`.
  The SDK's 1.32 same-origin redirect policy does not affect Graft: its HTTP
  client transports only talk to the daemon over a local socket at a fixed URL.

### Documentation

- **Current repository and language names**: the README, roadmap, bearing, public API
  notes and backlog name the Ambyte language and the `jim-editor` repository by
  their current names. Format identifiers, exported API names and historical
  records keep the old names.
- **Modular Graft design packet** (`docs/design/CORE_modular-graft-runtime-and-library.md`):
  separates embeddable Graft from its operator runtime, with a source ownership
  inventory. `src/api/tool-bridge.ts` stays with the operator compatibility facade, because
  its signatures carry MCP SDK types.
  `src/git/target-git-hook-bootstrap.ts` is split: its pure hook contract moves
  to the library, and building the hook script stays with the operator.

## [0.14.0] - 2026-09-11

### Added

- **Bounded WARP resident LRU**: the daemon's shared pool retains at most four
  logical `(repoId, writerId)` graph handles by default, including opens in
  progress. `GRAFT_WARP_MAX_RESIDENTS` selects a limit from 1 through 64.
  Operations own independent, idempotently releasable capabilities; workspace
  bindings retain routing metadata without pinning graphs between calls.
  A miss evicts the least recently used idle entry. Pinned entries remain
  protected, and an all-pinned pool rejects a new lane with a capacity error
  instead of growing. Eviction leaves durable Git-backed index data intact.
  Cross-repository rebind history uses one graph lease at a time, preserving
  previous and current continuity with a single resident slot.
  Recently released entries remain reusable; pool callers can select an idle
  limit of zero for eager release. The bound covers this pool's handles, not
  total daemon/worker memory or the size of an individual graph.
- **Resident lifecycle accounting**: failed opens release their reservations;
  rebind, history, attribution, and tool settlement release their operation
  capabilities without revoking a running invocation's captured route.
  Released leases refuse further app access. Status distinguishes unique
  repositories from resident writer lanes, including idle/opening entries;
  neither count measures process memory or verifies index freshness.
- **Daemon shutdown ownership**: shutdown closes admission, drains admitted
  initialization, and attempts session, monitor, worker, HTTP, and socket
  cleanup before reporting aggregate failures. Failed MCP connection after
  session publication retires the control-plane record and scratch directory.
  Construction and initial-request failures use the same retirement boundary.
  Socket removal suppresses only absence, signal shutdown reports errors with
  a nonzero exit status, and session release settles all cleanup obligations
  before aggregating failures.

### Fixed

- **Daemon status schema identity**: `graft.mcp.daemon_status` advances to
  `2.0.0` for the required `activeWarpResidents` field. Strict clients must
  select the v2 validator. The CLI text status projection is unchanged.
- **Daemon WARP writer identity**: the production daemon forwards each requested
  logical writer ID into `openWarp`, preserving distinct session lanes.

## [0.13.0] - 2026-09-06

### Added

- **Echo integration is fenced off from the published package**: a release gate
  (`test/unit/release/echo-independence.test.ts`) walks the import closure of
  both published entrypoints and fails if any unfinished Echo module, or the
  Echo kernel transport seam, becomes reachable. Only the two pure encoders,
  `src/echo/canonical-cbor.ts` and `src/echo/codec-runtime.ts`, are permitted.
  The gate also rejects any dependency named for Echo and any dependency
  resolved from a local path or git checkout, so installing
  `@flyingrobots/graft` can never require an Echo checkout or crate. The four
  Echo surfaces now carry an explicit work-in-progress header: the transport
  that would reach a real kernel speaks `graft.echo-kernel-command.v1`, a
  protocol no Echo build implements, and it remains unmerged on
  `cycle/real-echo-structural-history-provider`. The Echo shapes those headers
  cite were read at `echo@2048da5c` (2026-06-01) and nothing pins that sha, so
  they are labelled historical. Two of those headers previously claimed tests
  enforced non-wiring; nothing did, and now something does.

- **Daemon job concurrency is derived from the machine**: the scheduler now
  sizes itself from `os.availableParallelism()` — one lane fewer than the
  machine reports, floored at the previous hardcoded `2` so no small machine
  regresses. `DaemonJobScheduler` has always accepted `maxConcurrentJobs` and
  validated it; neither construction site ever supplied one, so the built-in
  default was unreachable and a cap of two applied to a ten-core workstation
  and a laptop alike. Two is right for one session against one repo and wrong
  as soon as several share a daemon: a fan-out of agents queues behind itself
  and every session waits on the slowest, including the one that started the
  fan-out. Deliberately not an environment variable and not stored
  configuration — a number in a shell profile outlives the machine it was
  measured for, and one in repository config travels to machines it was never
  measured for at all. `daemon-worker-child-pool.ts` already sized its process
  pool this way; the scheduler was the one place still holding a constant.

### Security

- **`fast-uri` raised to 3.1.6**: the `pnpm.overrides` block pinned `fast-uri`
  to `3.1.5`, which carries four HIGH advisories reachable through
  `@modelcontextprotocol/sdk > ajv > fast-uri` — host confusion via skipped IDN
  canonicalization (GHSA-5jgf-p345-68v8) and via percent-encoded scheme
  normalization (GHSA-fph4-wmhf-6fwf), and server-side request forgery via
  malformed IPv6 normalization (GHSA-f65p-4m7j-42xc) and via repeated hostname
  percent-decoding (GHSA-jqff-g426-hqxp). A pin intended to hold a dependency
  steady had frozen it on the vulnerable release. `pnpm security:check` now
  reports `critical=0 high=0`.

### Fixed

- **Requested-worktree authority**: daemon-routed repository reads now expose
  the absolute caller-requested root, canonical resolved worktree root, and
  resolved repository/worktree identities in both `_workspace` and
  `_receipt.workspace`. Routed resolution failures retain typed error codes,
  optional client identity hints fail closed when they contradict Git, active
  binding reuse and authorization both require the full resolved repository
  identity, path replacement cannot transfer authority between repositories,
  and a two-worktree `graft_since` regression proves that the active checkout cannot
  override an explicit `cwd`. Workspace-route output contracts reject empty or
  relative requested and resolved roots. The nine previously-version-1 routed
  MCP output contracts and their eight previously-version-1 direct CLI peers advertise
  schema version `2.0.0` for the added workspace-route evidence. Because
  `file_outline` and `read_outline` already used version `2.0.0`, those two
  contracts advance to `3.0.0` instead of changing an existing strict shape in
  place.

## [0.12.0] - 2026-08-09

### Added

- **Import binding diagnostics**: `graft_import_diagnostics` and
  `graft struct import-diagnostics` report structured first-party import
  shadows at an exact Git ref across Python, TypeScript/JavaScript, Rust, and
  Go.

### Changed

- **Release dependency security**: the release graph now resolves patched
  transitive versions of `tar`, `brace-expansion`, `fast-uri`, `hono`,
  `ip-address`, `postcss`, and `nanoid`, restoring the zero-high/critical
  advisory release gate without changing Graft's direct dependency majors.
- **Portable filesystem absence handling**: filesystem adapters may classify
  custom missing-path errors explicitly, while the live workspace boundary
  also recognizes standard portable missing-error shapes. Only confirmed
  absences become `ENOENT`, preserving non-Node not-found projections without
  swallowing permission or resource failures.
- **Code-show observation consistency**: live symbol search now carries the
  exact matched content through policy evaluation and range projection, so
  `code_show` observes each matched file once instead of re-reading mutable
  working-tree content between those stages. Match-only `code_find` and
  precision searches discard source after extracting matches instead of
  retaining every matched file through a repository-wide scan.
- **Snapshot admission diagnostics**: `SnapshotAdmissionError` now exposes a
  stable machine-readable code for each refused snapshot contradiction while
  retaining its descriptive message and detail.
- **Admitted snapshot immutability**: admitted descriptors, their aperture,
  read-view evidence, and the evidence property itself are frozen or locked
  after defensive copying. Admission validates that exact copy before retaining
  it, so mutable or effectful caller collections cannot detach reported
  provenance from retained bytes. Snapshot views keep retained bytes and
  aperture state in module-private storage so reflection or property injection
  cannot replace the content served under frozen evidence, and the completed
  view and exported authority prototype are frozen so callers cannot shadow or
  globally replace its authority methods. The admitted view is runtime-final,
  so a derived prototype cannot override those methods beneath valid evidence.
- **Repo workspace compatibility**: the semver-public `RepoWorkspace`
  constructor and `fs` member remain available to filesystem-backed callers.
  Analysis methods normalize that input to one `LiveWorkspaceReadSource`; new
  callers may supply `readView` directly. The normalized read authority is
  locked after construction so later property injection cannot redirect
  snapshot-backed analysis to live or forged bytes. Admitted views must name
  the same workspace root as their `RepoWorkspace`; mismatches throw the
  exported `WorkspaceRootMismatchError` with code `WORKSPACE_ROOT_MISMATCH`.
- **Admitted snapshot path identity**: snapshot views translate an absolute
  path beneath their exact evidence root back to the workspace-relative key
  carried by the admitted aperture. Standard traversal-protecting repository
  resolvers therefore compose with settled reads without turning admitted
  files into `UNADMITTED_PATH` refusals. Mapping follows the evidence root's
  path syntax: POSIX backslashes remain literal filename characters, while
  Windows drive and backslash-UNC roots accept either separator without
  aliasing a distinct POSIX path into admitted authority.
- **Outline output schema**: MCP `file_outline` and CLI `read_outline` now
  advertise schema version `2.0.0` for the cache-hit `actual` field. Wrapped
  and split body schema exports now share that contract; unrelated output
  contracts remain on their existing versions.
- **Invalid UTF-8 refusal metrics**: governed outline and range reads now emit
  the standard refusal projection for undecodable text, so tool metrics count
  those outcomes as refusals instead of successful outlines or reads. Refused
  outlines are also excluded from persisted successful-read attribution.
  MCP `changed_since` now delegates to the same workspace authority instead of
  replacement-decoding bytes through its own filesystem path, so invalid text
  is reported as `INVALID_UTF8` there as well.
- **Range provenance**: `read_range` records a requested line region only when
  it returns range content; refused and otherwise empty results retain the
  considered path without claiming that its region was accessed.
- **Snapshot read errors**: `UnadmittedPathError` and
  `MissingSnapshotBytesError` expose stable `UNADMITTED_PATH` and
  `MISSING_SETTLED_BYTES` codes alongside their descriptive messages.

- **Qualified reference confidence**: WARP indexing and cold-graph structural
  review now resolve first-party qualified module/package members across
  Python, TypeScript/JavaScript, Rust, and Go. Shadowed accesses are excluded
  from symbol edges and review counts, and breaking changes expose
  `referenceConfidence` plus relevant `referenceWarnings` without forcing a
  full WARP index. Absent or ambiguous Go declarations continue to emit no
  inferred symbol edge and now make the matching review count explicitly
  partial. Python assignment-expression targets inside comprehensions retain
  their enclosing lexical scope, and function-local imports shadow outer
  bindings before activating their imported module target. Declaration-only
  TypeScript modules participate in both qualified and static import
  resolution, and quoted Go module directives match their unquoted import
  paths. Rust `self` and `super` imports include enclosing inline-module paths,
  inline-module import aliases remain within their declaration lists, and
  aliases that may name an inline module in another file conservatively make
  matching owner-file counts partial instead of returning a complete zero.
  Python class-body imports remain visible to the class body without leaking
  into nested method, lambda, or class bodies, and bare `del` targets suppress
  imported-module inference throughout their containing function. Local
  TypeScript enum declarations suppress imported namespace inference in their
  lexical scope.
  Exact-ref committed scans now run before WARP acquisition, so a cold or
  unavailable graph cannot prevent authoritative committed-reference counts.
  When exact-ref scanning fails and bounded WARP evidence is used, the
  translated evidence now retains the scan failure reason.
  Incomplete import-diagnostics errors now identify the pinned commit that was
  analyzed rather than the caller's potentially moving symbolic ref.
  Each structural review now reuses one reading port across all breaking
  symbols, preserving its repository-analysis cache.
  Go package inference now stops at nested `go.mod` boundaries instead of
  attributing nested-module declarations to an importing parent module.
  Python exception aliases are now treated as function-wide locals and remain
  unavailable after handler cleanup in their defining module or class scope.
  Python `global` and `nonlocal` declarations preserve qualified import
  references before reassignment and suppress them only from the reassignment
  point onward.
  A later function-local Python import now supersedes earlier same-name local
  bindings for accesses after that import, while pre-import accesses remain
  excluded.
  Python class imports and class-local shadows now follow class-namespace
  visibility: they do not leak into nested bodies or comprehension bodies,
  while the outermost comprehension iterable still sees the class namespace.
  Python loop iterables at module and class scope, and loops targeting a
  `global` or `nonlocal` name, resolve before the loop target is assigned;
  function-local loop targets remain lexical across the whole function.
  Python qualified attribute writes and deletions no longer count as callers;
  matching exact-ref reviews report partial confidence for those unsupported
  monkey-patching semantics.
  First-party Python wildcard imports likewise emit no speculative caller edge
  while making exact-ref review counts for the imported module partial.
  TypeScript, TSX, and JavaScript namespace-member assignments, updates, and
  deletions receive the same precision-preserving partial-confidence posture.
  TypeScript value bindings now shadow value-qualified accesses without
  suppressing independent type-namespace references; class and enum
  declarations continue to shadow both meanings.
  TypeScript `import alias = require("./module")` bindings now resolve the same
  first-party qualified member references as namespace imports.
  Extensionless JavaScript namespace imports prefer JavaScript source files in
  mixed-source trees, while TypeScript callers retain TypeScript-first and
  compiled `.js`-specifier resolution.
  Repository-root TypeScript and JavaScript namespace imports now resolve from
  the repository root instead of the importing file's directory.
  TypeScript and JavaScript parameter bindings now cover their full default-
  initializer environment, including self-references and references to later
  parameters.
  Named TypeScript and JavaScript function and class expressions now shadow
  matching imported namespaces only within their expression bodies, with
  function names remaining value-only in TypeScript.
  Rust qualified type paths such as `api::Target` now produce the same
  declaring-symbol reference evidence as qualified value paths.
  Direct Rust `crate::`, `self::`, and `super::` paths now resolve qualified
  value and type references without requiring a local `use` binding.
  Nested Rust paths such as `api::nested::run()` now resolve through the
  imported parent module to the child module's declaring file.
  Nested Rust paths whose child module has no distinct source file now lower
  matching owner-file confidence instead of disappearing from the analysis.
  Possible crate-root inline modules conservatively lower confidence for every
  applicable `lib.rs` or `main.rs` owner.
  Rust value parameters, locals, patterns, functions, constants, and statics
  no longer shadow module paths; type/module items and generic type parameters
  remain conservative type-namespace shadows.
  Rust type/module item shadows are now confined to their nearest block or
  inline-module declaration list instead of suppressing sibling modules.
  Mixed Rust `use` declarations now retain resolved first-party leaves while
  conservatively shadowing same-name unresolved or external leaves.
  External Rust declarations such as `mod api;` now bind the corresponding
  first-party module file for qualified value and type references, including
  paths nested in inline modules.
  Exact-ref scans now normalize relative Python `importlib` specifiers and
  conservatively report partial confidence for nonliteral dynamic import
  targets or member names that could affect the reviewed symbol.
  Python dynamic module names preserve extension-like final segments such as
  `pkg.go` instead of misclassifying them as source-file suffixes.
  Import-diagnostic scans now fail closed when a supported source at the
  pinned ref contains parse errors, preserving the exhaustive meaning of a
  successful `{ ref, diagnostics, summary }` response.
  Qualified-reference inference now uses a typed per-language adapter registry
  over separate contract, binding, shadow, access, and orchestration modules;
  the TypeScript import resolver remains an independent unchanged pass.
  Runtime supported-language membership is derived from that exhaustive
  adapter registry instead of repeating a second language list.
  Go shadow diagnostics fall back to a meaningful package directory when an
  imported first-party package has no tracked source file.
  Committed scans containing supported-language parse errors report partial
  confidence rather than a false complete result. The expanded `graft_review`
  / `struct_review` wire contract is versioned as `2.0.0`; unchanged output
  contracts remain at `1.0.0`.

- **CI test feedback**: pull request CI now keeps the release-grade
  Docker-isolated full test suite on the Node 22 lane while making the Node 20
  lane an explicit host-side package compatibility smoke, avoiding a duplicate
  Dockerized full-suite run that did not actually execute inside Node 20.

## [0.11.1] - 2026-07-05

### Added

- **Release workflow guidance**: contributor guidance now requires operators to
  inspect the tag-triggered GitHub Actions release workflow, individual job
  state, job logs, GitHub Release assets, and npm registry state before
  claiming release or publish success. It also records the release invariant
  that releases must be cut only from version-tagged commits already on `main`;
  release branches, pull request heads, local-only commits, and untagged commits
  are not release authorities.

## [0.11.0] - 2026-07-05

### Added

- **Obstruction receipt projection preservation**: Edict projection bundles now
  include an explicit `echoReceipt` slot so future Edict projection providers
  can pass Echo obstruction receipt review payloads through Graft without
  reclassifying them as hard rejections or scheduler counterfactuals. Graft
  preserves the outcome kind, Target IR digest, reason kind, reason payload, and
  opaque receipt review object, while rejecting top-level `receiptDigest` fields
  until canonical Echo receipt bytes exist. `StructuredBuffer` keeps the default
  Edict CLI request limited to syntax, diagnostics, Core, and Target IR; this
  slice does not execute Echo, admit Jim artifacts, canonicalize receipt bytes,
  or interpret obstruction semantics.
- **Profile-aware Wesley SDL provider seam**: projection registries can now
  register a Wesley provider for `.graphql` and `.graphqls` buffers. When a
  `projectionProfileResolver` resolves `wesley-sdl` authority context,
  `createStructuredBuffer(...)` and `createProjectionBundle(...)` pass dirty
  buffer text, basis, emit set, and the exact `ResolvedAuthorityContext` to the
  provider, surface Wesley syntax and diagnostics through the common projection
  slots, expose the Wesley projection sidecar through
  `StructuredBuffer.wesleyProjection()`, and preserve authority-owned payload
  lanes without interpreting descriptor semantics. Wrong-profile diagnostics
  remain provider-owned, mismatched registry provider kinds fail closed, and
  provider failures surface as
  `PROJECTION_PROVIDER_UNAVAILABLE`. This slice does not add TOML discovery,
  Wesley CLI/WASM transport, Echo execution, Jim admission, or settlement
  authority.
- **Projection authority context bundles**: `createStructuredBuffer(...)` and
  `createProjectionBundle(...)` can now accept a `projectionProfileResolver`
  plus optional `profile` override, attach the resolved authority context to
  warm projection bundles, and pass that same context to registry-routed
  providers. Bundles distinguish `not_configured`, `resolved`, and `failed`
  authority states so editor hosts can display profile ids, profile digests,
  routing digests, provider ids, language ids, and semantic extension
  identities before the profile-aware Wesley provider lands. Resolver failures
  are surfaced as structured projection results and skip provider invocation;
  this slice does not parse `graft.projections.toml`, interpret Wesley SDL, run
  Echo, admit Jim artifacts, or claim settlement authority.
- **Projection profile resolver**: editor hosts can now construct an in-memory
  `ProjectionProfileResolver` with `createProjectionProfileResolver(...)` to
  resolve dirty-buffer names to projection authority context before the
  profile-aware Wesley provider lands. The resolver computes deterministic
  `profileDigest` and `routingDigest` review strings, treats blank profile
  overrides as absent, returns structured failures for unknown profiles,
  ambiguous route matches, and no-provider cases, and keeps profile identity
  separate from routing identity. Resolver config rejects lossy digest
  preimages, sparse option arrays, fallback/profile language mismatches,
  negated route globs, and malformed fallback file extensions before
  resolution. Profile digests preserve JSON option keys named `__proto__` and
  are independent of semantic extension declaration order using locale-free
  code-point comparison. The resolver itself does not parse
  `graft.projections.toml` or interpret Wesley SDL, descriptor, Echo, Edict, or
  Colorful semantics.
- **Projection provider registry**: editor hosts can now create a
  `ProjectionProviderRegistry`, register an Edict provider by language id and
  file extension, and pass the registry to `createStructuredBuffer(...)` or
  `createProjectionBundle(...)`. The registry routes `.edict` buffers through
  the existing Edict projection provider, supports explicit `language` routing
  for synthetic dirty buffers, and keeps the direct `edictProjector` option for
  compatibility. Blank language ids are treated as absent during registry
  lookup. The registry is a routing shell for current and future provider
  bindings only; it does not execute Echo, admit bundles, or make Graft own
  language-specific semantics.
- **Edict projection bridge**: buffer-native editor integrations can now opt
  into an `EdictProjectionProvider` for `.edict` buffers. Graft exports
  `createEdictCliProjectionProvider(...)` and `EdictProjectionError`, shells out
  through the existing `ProcessRunner` port, sends dirty source text to Edict
  over stdin JSONL, maps Edict syntax byte offsets into Graft row/column spans,
  preserves compiler diagnostics, and exposes Core/Target IR projection slots
  with explicit `not_requested`, `available`, `blocked`, and `failed` states.
  Without a
  projector, `.edict` buffers are recognized and report
  `PROJECTION_PROVIDER_UNAVAILABLE`; this bridge does not execute Echo or admit
  bundles.

### Fixed

- **XML and SVG projection authority failures**: native XML/SVG syntax,
  outline, diagnostics, and fold projections now preserve
  `PROJECTION_AUTHORITY_UNAVAILABLE` instead of emitting fallback projection
  lanes when explicit profile resolution fails.

## [0.10.1] - 2026-06-25

### Added

- `graft --version` and `graft -V` now print the package version, and grouped
  help includes the same version identity without requiring repository or daemon
  initialization.

### Fixed

- **Colorful prose IR compatibility**: the prose projector now accepts
  `OutlineNode.nodeId: Int!` and `childNodeIds: [Int!]!` from the real
  `colorful.syntax/v1` contract, normalizing those integer IDs to Graft's
  internal string keys instead of rejecting valid `colorful ir` output.
- **Wesley release gate source**: CI and release workflows now install the
  project-declared `wesley-cli` from crates.io instead of a pinned Git revision,
  and the structural-history codec artifact has been regenerated with
  `wesley-cli 0.1.0` plus Graft's deterministic `Hash`/`Json` scalar shims.

## [0.10.0] - 2026-06-24

### Added

- **Colorful prose projection seam**: buffer-native projections can now opt into
  a `ProseProjectionProvider`, and Graft exports a Colorful CLI adapter for
  hosts that want `.txt` buffers projected through `colorful ir -` from
  `colorful >= 0.2.1`. The projector validates `colorful.syntax/v1`, the pinned
  vocabulary hash, the source content hash, and UTF-8 byte ranges before
  returning normal Graft syntax spans, paragraph/sentence outlines, and jump
  tables. MCP `file_outline` and large-file `safe_read` calls now use that
  adapter when `colorful >= 0.2.1` is available on `PATH`, while unsupported
  `.txt` behavior remains unchanged when no projector is configured or the CLI
  is unavailable.
- **Structural basis kind for unpinned committed history**: structural-history
  schema v0.2 adds `UNPINNED_COMMITTED` so committed git-warp readings with no
  `ref` and no `head` no longer masquerade as `GIT_REF` rows with a null
  `refName`. Wesley-generated declarations, LE-binary codecs, manifest hashes,
  the Echo package descriptor, and generated-model parity tests now pin that
  `GIT_REF` means a named ref basis.
- **Generated-model parity for structural readings** (slice 4, last
  Graft-only pre-Echo slice): `src/echo/structural-reading-generated-model.ts`
  maps git-warp-backed `StructuralReadingResult` values onto the
  Wesley-generated `StructuralReading`/`StructuralReadingEvidence`/
  `StructuralBasis` triple and back, loss-free. Ids and payload digests are
  sha256 over canonical JSON (deterministic, no clock, no randomness); the
  mapping refuses to emit `ECHO_NATIVE` from translated substrates with a
  typed error naming the `fallback_translated_is_not_native_continuum`
  invariant, and the reverse path raises typed obstructions for
  generated-only enum values, digest mismatches, and mismatched pairs.
  Parity fixtures prove `graft_dead_symbols` and the `graft_review`
  reference-count path produce deep-equal output through the
  generated-model round-trip. Public behavior is unchanged.

### Changed

- **Release security floor**: release packaging now resolves Vite and Hono to
  patched versions required by the release security gate.
- **Graft-managed workspace registry hardening**: workspace observation now
  serializes first-time installation ID creation, fails closed when managed
  storage cannot be made private, rejects symlinked or unsafe registry storage
  records before reading them, quarantines unsupported registry metadata instead
  of reusing it, rejects malformed installation IDs, recovers stale first-time
  installation locks, caps remote collection during daemon authorization, strips
  userinfo from scp-like and malformed URL-style remote URLs, preserves spaces
  in daemon-collected remote paths, serializes concurrent first workspace
  observation, and only lets observations without explicit repository evidence
  reuse unknown incarnations that have no durable cache or history attachments.
  Strong same-path replacement evidence now quarantines the prior incarnation
  directory before advancing the workspace pointer.
- **Workspace-store contract taxonomy**: Slice 0 conformance failure codes are
  now all included in the frozen `errorTaxonomy`, and the contract test rejects
  covered conformance rows whose failure codes are absent from that taxonomy.

## [0.9.0] - 2026-06-10

### Added

- **Fake Echo-shaped TypeScript witness**: Graft proves its Echo-facing seam
  before any real Echo runtime exists. The canonical schema gains its first
  Intent (`recordGitWarpImportBatch`), Wesley 0.0.5 emits LE-binary var
  codecs (`src/generated/graft-structural-history.codec.generated.ts`), and
  a new app-safe stack — `EchoKernelTransport` byte seam, EINT v1 +
  canonical-CBOR envelope codec, typed structural-history client, and an
  Echo-backed `StructuralReadingPort` adapter mapping Echo's
  `ContractObstructionKind` taxonomy into Graft freshness/residual posture —
  is exercised end to end by a deterministic fake transport. The fake
  mirrors Echo's wire-level authority enforcement (`FORBIDDEN_CONTROL_INTENT`
  for the reserved control op id), and guard tests keep the Echo adapter out
  of production contexts. No public surface changes.
- **Structural-history Echo package descriptor**: Graft now carries a
  deterministic descriptor for the structural-history package it expects Echo
  to host later, with repo-root-relative schema and generated-artifact
  identities, descriptor-only Echo posture, and a local drift check wired into
  `pnpm schema:structural-history:check`.
- **Structural history schema authority**: Graft now carries a canonical
  `schemas/graft-structural-history.graphql` schema with Wesley-generated
  TypeScript contracts and a deterministic artifact drift check, establishing
  the schema-first Echo migration boundary without changing Echo or Wesley.
- **Structural source span invariants**: The canonical structural-history schema
  now rejects source spans whose end offsets or present end lines precede their
  starts.
- **Opened workspace paths**: MCP sessions can now call `workspace_open` to
  open another git worktree path, activate it by default, and inspect opened
  paths through `workspace_list_opened` without adding per-tool `cwd` routing.
- **Symbol history locations**: `graft_blame` and `graft symbol history`
  now carry per-version path and available line-range facts from WARP symbol
  timelines without adding a second `code_show` history response shape.

### Changed

- **Structural history generation gate**: `pnpm schema:structural-history:check`
  now requires a configured Wesley CLI, verifies the pinned CLI version and L1
  registry hash, regenerates the TypeScript artifact from GraphQL, and
  byte-compares it with the committed generated file. CI and release workflows
  install Wesley from a pinned release commit before running the check, and
  `pnpm release:check` includes the same gate.
- **Structural reading boundary**: `graft_review` impact counts and
  `graft_dead_symbols` now read through a Graft-owned
  `StructuralReadingPort` with explicit `echo-native`,
  `git-warp-imported`, and `fallback-translated` evidence labels, preserving
  existing public response shapes while preventing current git-warp readings
  from masquerading as Echo-native witnesshood.

### Fixed

- **Structural reading residual posture**: Reference-count readings now
  report a partial residual posture when committed import-scan fallback
  evidence is unavailable after a zero-count WARP graph reading.

### Security

- **Dependency audit posture**: Patched audited transitive dependencies through
  pnpm overrides for `brace-expansion` and `qs`, preserving a clean release
  security gate.

## [0.8.0] - 2026-05-13

### Added

- **Top-level structural review CLI**: `graft review --base <ref>
  [--head <ref>]` now renders a human-readable structural review summary
  from the existing `graft_review` model, while `--json` keeps the
  schema-validated `graft.cli.struct_review` payload for agents.
- **Structural test coverage map**: `graft_test_coverage` and
  `graft struct test-coverage [--src <path>] [--tests <path>]` now
  report exported source symbols with or without bounded test-directory
  references, explicitly labeled as structural/reference coverage rather
  than execution coverage.
- **Git enhance provenance hints**: `git graft enhance --since <ref>`
  now adds a bounded provenance-hints section for changed symbols using
  WARP-backed blame facts when available, including ambiguity,
  creation/signature-change commits, reference count, and unavailable
  blame reasons.
- **Symbol history timeline**: `graft symbol history <symbol>
  [--path <path>]` now renders a timeline-first human view over the
  existing provenance-backed `graft_blame` facts while preserving the
  `graft.cli.symbol_blame` JSON schema.
- **Dead symbol detection**: `graft_dead_symbols` and `graft struct
  dead-symbols [--limit <n>]` now list symbols removed from indexed WARP
  history and not subsequently re-added.
- **Review cooldown status helper**: `graft review cooldown [--pr
  <number>]` now reads PR comments via `gh pr view --json comments`,
  detects CodeRabbit rate-limit markers, and reports local ready,
  cooldown, or unknown status; `--comments-file` supports fixture-backed
  checks.
- **Rust structural parsing**: parser-backed outlines, governed reads,
  structural diffs, and WARP indexing now recognize `.rs` files using
  the bundled Rust tree-sitter grammar.
- **GraphQL structural parsing**: parser-backed outlines, governed
  reads, structural diffs, and WARP indexing now recognize `.graphql`,
  `.gql`, and `.graphqls` files using a compatible GraphQL
  tree-sitter WASM grammar with GraphQL-specific outline kinds for
  objects, fields, inputs, scalars, unions, directives, operations,
  fragments, schema declarations, and enum values, with fixture coverage
  for Continuum/Wesley-style contract schemas.
- **Python structural parsing**: parser-backed outlines, governed reads,
  structural diffs, and WARP indexing now recognize `.py` and `.pyi`
  files using the bundled Python tree-sitter grammar. Outlines cover
  functions, async functions, classes, public methods, class fields, and
  uppercase module constants.
- **Go structural parsing**: parser-backed outlines, governed reads,
  structural diffs, and WARP indexing now recognize `.go` files using
  the bundled Go tree-sitter grammar. Outlines cover packages,
  functions, receiver methods, structs, interfaces, constants, and
  variables.
- **JSON structured config projection**: parser-backed outlines,
  governed reads, structural diffs, and WARP indexing now recognize
  `.json` files using the bundled JSON tree-sitter grammar. Outlines
  summarize top-level config keys with bounded nested object children.
- **TOML structured config projection**: parser-backed outlines,
  governed reads, structural diffs, and WARP indexing now recognize
  `.toml` files using the bundled TOML tree-sitter grammar. Outlines
  summarize tables, array tables, and bounded package/tool fields.
- **YAML structured config projection**: parser-backed outlines,
  governed reads, structural diffs, and WARP indexing now recognize
  `.yaml` and `.yml` files using the bundled YAML tree-sitter grammar.
  Outlines summarize top-level keys and bounded nested mapping anchors.
- **Docker auto-start helper**: the isolated test runner now attempts to
  launch Docker Desktop on macOS before failing the Docker daemon
  preflight, while keeping the existing explicit fallback guidance for
  unsupported or failed startup paths.
- **Bounded WARP semantic enrichment seam**: `indexHead` accepts an
  optional semantic enrichment provider for explicit-path indexing,
  emits same-file `calls` edges and `typeof` symbol properties from
  accepted provider facts, caps per-file semantic facts, and reports
  unavailable providers without breaking tree-sitter indexing.
- **Git version startup guard**: CLI, stdio MCP, and daemon startup now
  fail early when the installed Git is below the plumbing baseline
  needed for flags such as `--path-format`. Hosts can also call
  `ensureGitVersionSupportsGraft(...)` from the root package export.
- **Method glossary**: `docs/method/GLOSSARY.md` defines core project
  terms including WARP, causal provenance, strand, worldline, checkout
  epoch, and workspace overlay.

### Changed

- **Lazy parser runtime**: Tree-sitter and grammar WASM loading now
  happens through an explicit `ensureParserReady()` path instead of
  top-level await, reducing cold-start pressure for runtimes that do
  not parse immediately.
- **MCP orchestration staging**: MCP invocation and server construction
  are split into named stages and factories, preserving tool behavior
  while reducing orchestration debt.
- **Unified governed read logic**: MCP `safe_read` delegates cache and
  structural-diff decisions to `RepoWorkspace.safeRead`, keeping the
  MCP and direct library surfaces aligned.
- **WARP symbol identity hardening**: symbol-id encoding and decoding
  now route through `SymIdCodec`, and `indexHead` uses a lighter patch
  payload estimator instead of serializing full patch JSON for budget
  checks.

### Fixed

- **Structural test coverage review fix**: `graft struct
  test-coverage` now skips tracked test files deleted from the working
  tree before running reference searches, so unstaged or staged test
  deletions degrade to uncovered symbols instead of failing on missing
  paths.
- **Review truth follow-up**: CodeRabbit cooldown detection now ignores
  unauthored rate-limit text by default, structural test coverage batches
  symbol reference searches per run, CLI render schemas use strict object
  definitions directly, and review-facing model/render tests cover empty
  history plus provenance-hint output.
- **Review truth collision follow-up**: CodeRabbit cooldown detection now
  returns unknown when any authored rate-limit marker lacks timestamp or
  duration evidence, and structural test coverage avoids substring
  matches while attributing duplicate exported symbol names to the
  referenced source file.
- **Structural review PR feedback**: `graft review` and
  `graft struct review` now require `--base` at parse time, nested
  object-literal defaults no longer compact into malformed signatures,
  and Rust impl/trait extraction uses the grammar's `body` field
  without a dead fallback.
- **PR review hardening follow-up**: Docker auto-start polling no longer
  uses `Atomics.wait` on the main thread, Docker probe subprocesses are
  bounded, parser warmup fire-and-forget paths consume rejected promises,
  `SymIdCodec` rejects malformed IDs and escapes delimiter characters,
  WARP structural path filters are directory-boundary safe, the MCP server
  passes injected Git clients through `ToolContext`, and playback tests avoid
  Node 21-only `import.meta.dirname`.
- **Release gate stability**: the Docker-isolated test runner now bounds
  default Vitest worker concurrency unless an explicit `--maxWorkers`
  argument is supplied, keeping full-suite release validation stable under
  constrained Docker resources.
- **Parser readiness follow-up**: root library hosts can now call
  `ensureParserReady()` before synchronous structured-buffer use, while
  pre-warm sync projection bundles return explicit partial parser
  unavailable results instead of throwing. Outline cache writes are
  best-effort after successful governed reads, lazy outline snapshots
  share in-flight work, and WARP indexing reuses the parsed tree for
  outline extraction.
- **Projection bundle README example**: direct `StructuredBuffer` usage
  now shows explicit disposal, while `createProjectionBundle(...)` is
  documented as the lifecycle-owning wrapper.

## [0.7.1] - 2026-04-30

### Fixed

- **npm package runtime shape**: The published package now ships built
  `dist/` output without `src/`, keeps `tsx` as development-only
  tooling, runs the package bin and generated Claude hook commands from
  compiled JavaScript, migrates generated v0.7.0 Claude hook commands
  through `graft init --write-claude-hooks`, declares
  targeted `sideEffects` metadata for parser initialization, pins the
  patched `postcss` transitive used by Vite, and guards manual publishes
  with `prepublishOnly`.

## [0.7.0] - 2026-04-30

### Added

- **Sludge detector**: `doctor` can run an opt-in parser-backed
  structural smell scan with `sludge: true` or `graft doctor --sludge`.
  It reports typedef/class imbalance, JSDoc cast density, homeless
  constructor functions, free functions operating on project types, and
  high-symbol-count files.
- **Refactor difficulty score**: `graft_difficulty` and
  `graft symbol difficulty` report a scalar per-symbol refactor score
  from WARP churn curvature and reference-edge friction.
- **WARP snapshot indexing**: `indexHead` is now the canonical
  snapshot-based indexing path and emits commit, file, directory,
  symbol, and AST facts with tick metadata.
- **Cross-file import resolution**: WARP now records import,
  re-export, and namespace reference edges for graph-native reference
  queries.
- **Outline-diff commit trailer**: `formatStructuralDiffTrailer` +
  `parseStructuralDiffTrailer` for embedding structural diffs in
  git commit messages as machine-readable trailers.
- **Background indexing with monitor_nudge**: `monitor_nudge` MCP
  tool triggers immediate re-index for a running monitor. For
  post-commit hooks to notify graft that HEAD changed.
- **Structural drift detection**: `checkNumericClaim` and
  `checkPatternProhibition` verify doc claims against reality —
  numeric counts and pattern prohibitions.
- **Drift sentinel**: `runDriftSentinel(ctx, options)` scans all
  tracked markdown files for stale symbol references against the
  WARP graph. Returns pass/fail verdict for pre-commit hook use.
- **WARP-based reference counting for structural-review**: `graft_review`
  now counts symbol references via WARP graph traversal instead of
  ripgrep. More precise (actual imports) and faster (no subprocess).
- **Stale docs checker**: `checkStaleDocs` cross-references markdown
  symbol mentions against the WARP graph to detect outdated docs.
  `checkVersionDrift` compares CHANGELOG vs package.json versions.
- **Session knowledge map**: `knowledge_map` MCP tool answers "what
  do I already know?" — observed files, symbols, staleness flags,
  and per-directory coverage.
- **Symbol history timeline**: `symbolTimeline(ctx, name, filePath?)`
  returns every version of a symbol across commits — signature, line
  range, presence, and change kind, ordered by tick.
- **Dead symbol detection**: `findDeadSymbols(ctx, options?)` finds
  symbols removed from the codebase and never re-added. Supports
  `maxCommits` depth limiting. Uses WARP snapshot diffs, no grep.
- **Monitor tick ceiling tracking**: `runMonitorTickJob` skips
  `openWarp` and `indexHead` when HEAD hasn't changed since the last
  indexed commit. Idle monitor ticks are now near-zero-cost.
- **Daemon-backed stdio MCP runtime**: `graft serve --runtime daemon`
  exposes the tested daemon bridge as a release-facing MCP runtime, and
  `graft init --mcp-runtime daemon --write-*-mcp` can generate client
  config for daemon-backed stdio instead of repo-local stdio.
- **Read-only daemon status surface**: `graft daemon status
  [--socket <path>]` renders daemon health, session counts, workspace
  posture, monitor summary, scheduler pressure, and worker pressure
  without adding daemon mutation actions.
- **Git-facing enhance first slice**: `git graft enhance --since <ref>`
  and `git-graft enhance --since <ref>` compose shipped structural
  since and export-surface facts into a concise review summary, with
  schema-validated JSON available through `--json`.
- **Governed exact replacement edit**: `graft_edit` is a narrow MCP
  edit tool for one exact replacement through Graft's path, policy,
  schema, and filesystem-port boundaries.
- **Agent drift advisory**: `graft_edit` responses can include optional
  advisory `driftWarnings` when a same-session edit removes then later
  reintroduces the narrow `jsdoc_typedef` structural pattern.

### Changed

- **WARP context boundary**: `WarpHandle` was removed in favor of
  direct git-warp types carried through `WarpContext`, with fail-closed
  strand routing hooks for future strand isolation.
- **Structural query read paths**: structural queries now use
  `traverse`, `QueryBuilder`, and tick receipts instead of broad
  `getEdges()` scans.
- **WARP-backed structural operations**: `graft_log`, `graft_churn`,
  `graft_blame`, and `graft_review` now use WARP graph data for their
  MCP execution paths.
- **Aggregate-backed structural churn**: `graft_churn` now computes
  live-symbol change counts with WARP `QueryBuilder.aggregate()`, while
  preserving removed-symbol churn from tick receipt evidence.
- **`graft_blame` output shape**: WARP-backed blame returns tick-aware
  symbol timeline data and a simplified `createdInCommit` value. This
  is a breaking pre-1.0 MCP schema change for consumers scraping the
  old result shape.
- **Daemon runtime selection**: repo-local `graft serve` remains
  unchanged, while daemon-backed operation is now an explicit
  `--runtime daemon` choice with clear setup docs.
- **Release scope truth**: full LSP semantic enrichment and the
  remaining medium-risk slice-first read sweep are preserved as
  post-v0.7.0 follow-up cards instead of active release blockers.

### Removed

- **Legacy commit-walking indexer**: removed the old `indexCommits`
  pipeline and related model/graph helpers. `indexHead` is the active
  indexing path.

### Fixed

- **Agent worktree hygiene**: added `pnpm guard:agent-worktrees`,
  wired it into release preflight and the repo-local pre-commit hook,
  and covered forced embedded-repo gitlinks under `.claude/worktrees/`.
- **Export surface semver impact**: `exportSurfaceDiff` now treats
  breaking signature changes conservatively. Required parameter
  additions, removed parameters, parameter type changes, and return
  type changes are `major`; additive optional parameters are `minor`.
- **Reference edge scan**: `referencesForSymbol` no longer scans all
  graph edges; it traverses incoming `references` edges from the target
  symbol/file node.
- **Keep a Changelog version drift**: `checkVersionDrift` now accepts
  bracketed headings such as `## [0.7.0] - YYYY-MM-DD`.
- **Dockerized test isolation**: default `pnpm test` now runs in a
  copy-in Docker container so validation cannot inherit the operator's
  live checkout Git hooks or Git environment.
- **Full-suite timeout nondeterminism**: test MCP servers and daemon
  integration tests now use explicit temp-only Git/runtime seams to
  avoid hidden WARP/server work under full-suite load.
- **Repo path symlink-parent escape**: repo path resolution validates
  the nearest existing ancestor so future create/write tools cannot
  escape through an existing symlinked parent directory.
- **Monitor indexing ceiling**: background monitor ticks now batch
  explicit paths through the existing `indexHead` cap instead of
  failing every tick for repos with more than 64 parseable files.
- **WARP structural log metadata**: `indexHead` now persists commit
  message, author, email, date, and timestamp on commit nodes so
  `graft struct log` retains user-visible commit context.
- **Cold WARP structural review impact**: `graft_review` now preserves
  breaking-change impact counts on fresh worktrees by falling back to a
  bounded import/re-export scan when graph reference edges are not
  available yet.
- **Backlog dependency DAG**: the checked-in DAG now renders
  `blocked_by`, `blocking`, and `blocked_by_external` relationships
  from backlog card frontmatter.

## [0.6.1] - 2026-04-19

### Fixed

- **CI test fixes**: release gate test excludes build artifact `dist/`
  from existence check. Package docs test updated for moved doc paths.

## [0.6.0] - 2026-04-18

### Added

- **Runtime port guards**: `assertFileSystem()`, `assertJsonCodec()`,
  and `assertToolContext()` validate adapter contracts at construction
  time. Plumbing conformance test catches drift against
  `@git-stunts/plumbing`.
- **Secret scrubbing**: shared `scrubSecrets()` and
  `sanitizeArgValues()` redact sensitive keys, truncate oversized
  values, and scrub secret patterns across both `run_capture` output
  and observability arg logging.
- **Path escape invariants**: dedicated test suite for traversal
  attacks, symlink escapes, and root-confinement.
- **Worktree identity canonicalization**: `fs.realpathSync` resolves
  path aliases (`/tmp` vs `/private/tmp`) before deriving workspace
  IDs.
- **Tool-call provenance footprints**: `ToolCallFootprint` records
  paths, symbols, and line regions per tool invocation. Read-family
  and search tools instrumented.
- **Canonical symbol identity projection**: `graft_diff` and
  `graft_since` enrich diff entries with `identityId` from WARP
  `sid:*` anchors when indexed. Graceful degradation when unavailable.
- **Dynamic project root**: `GRAFT_PROJECT_ROOT` env var overrides
  the default `process.cwd()` binding. Git root auto-detection
  fallback.
- **Implicit daemon binding**: daemon-mode sessions auto-bind when
  a repo-scoped tool is called with path evidence, removing the
  mandatory `workspace_bind` step.
- **Attribution fallback hardening**: transport session, environment
  inference (CI/CD, editor detection), and session continuity
  strategies reduce `actor:unknown` to the exception path.
- **Anti-sludge policy**: semgrep rules and shell checks for
  boundary discipline, banned patterns, and core-layer hygiene.
- **`toJsonObject()` DTO bridge**: universal serialization boundary
  between typed operation results and `ctx.respond()`.

### Changed

- **Explicit execution context**: `ToolHandler` now receives `ctx`
  as an explicit parameter `(args, ctx)` instead of closing over it
  via `createHandler(ctx)`. `AsyncLocalStorage` removed from
  execution context threading.
- **Session concept disambiguation**: `SessionTracker` renamed to
  `GovernorTracker`, `RegisteredSession` to `RegisteredTransport`,
  `WorkspaceSessionMode` to `WorkspaceMode`. Wire format preserved.
- **MCP composition decomposition**: `server.ts` split into barrel +
  `server-context.ts` + `server-invocation.ts`. `repo-state.ts` into
  4 sub-modules. `daemon-control-plane.ts` into `control-plane/`.
  `daemon-repos.ts` into `repo-overview/`. `daemon-worker-pool.ts`
  into 3 sub-modules. `persistent-monitor-runtime.ts` into 3
  sub-modules. `workspace-router.ts` gains capability and history
  sub-modules.
- **Parser decomposition**: markdown extraction split into
  `src/parser/markdown.ts`. Parser reclassified as application module
  (Layer 3) with enforced hex layer guardrails.
- **Result type hardening**: `MetricsSnapshot`, `MetricsDelta`,
  `DecisionEntry`, `StateSaveResult`, `StateLoadResult` promoted to
  runtime classes. `[key: string]: unknown` index signatures removed
  from all operation results. Receipt builder uses mutable draft
  instead of `as` casts.
- **`code_find` approximate discovery**: plain-text queries now use
  case-insensitive exact/prefix/substring matching with deterministic
  ranking.
- **Claude hook governed reads**: `PreToolUse` now redirects large
  JS/TS native `Read` calls to graft's bounded-read path.
- **Codex bootstrap posture**: `graft init --write-codex-mcp` now
  seeds `AGENTS.md` alongside `.codex/config.toml`.
- **MCP runtime observability**: sessions emit metadata-only events
  to `.graft/logs/mcp-runtime.ndjson`, receipts carry `traceId` and
  `latencyMs`.
- **Map tool collector extraction**: `map.ts` reduced from 328 to
  52 lines; collection logic in `map-collector.ts`.
- **Typed diagnostic responses**: `DoctorResponse`, `StatsResponse`,
  `ExplainResponse`, `SetBudgetResponse`, `RunCaptureResponse`.

### Fixed

- **Worktree identity drift on macOS**: `/tmp` and `/private/tmp`
  aliases no longer produce different workspace IDs.
- **`GRAFT_PROJECT_ROOT` env var**: MCP servers no longer hardcoded
  to their own repo path.
- **Path resolver security**: absolute paths now confined to project
  root. Symlink escapes detected via `fs.realpathSync` double-check.
- **WARP symbol disambiguation**: `symNodeId` uses qualified names
  (`Header.render` vs `Footer.render`) — same-named methods across
  classes no longer collide.
- **WARP indexer error propagation**: `IndexResult` is a discriminated
  union. Git failures propagate instead of producing silently empty
  graphs.
- **Daemon session cleanup**: session directories removed on close
  instead of leaking forever.
- **Rotating log preservation**: oversized entries preserved instead
  of erasing the entire log during rotation.
- **`graft_map` output caps**: `MAX_MAP_FILES=100`, `MAX_MAP_BYTES=50000`
  with automatic summary-only fallback. Budget-exhausted sessions get
  compact `BUDGET_EXHAUSTED` response.
- **hono vulnerability**: override to >=4.12.14 patches HTML
  injection in `hono/jsx` SSR (Dependabot alert #10).

## [0.5.0] - 2026-04-11

### Added

- **Between-commit activity view**: new bounded `activity_view` MCP
  tool and `graft diag activity` CLI peer surface for inspecting
  recent local `artifact_history` around the active causal workspace.
- **Persisted local history substrate**: continuity, attribution,
  staged-target, transition, and recent read/stage activity now
  survive across local sessions as bounded artifact history.
- **Same-repo concurrency posture**: bounded `repoConcurrency`
  summaries and lawful same-worktree cross-session handoff semantics.

### Changed

- **Reactive workspace footing**: checkout-boundary footing, hook
  posture, and forked-vs-stable lineage are now explicit product truth
  instead of implied inference.
- **Semantic transitions**: bounded surfaces now summarize
  `index_update`, `conflict_resolution`, `merge_phase`,
  `rebase_phase`, `bulk_transition`, and lawful `unknown` with
  transition-aware guidance.
- **Signpost docs**: README, GUIDE, BEARING, VISION, release notes,
  and the new CLI/MCP/advanced signposts now reflect the 0.5.0
  release cut.

## [0.4.0] - 2026-04-05

### Added

- **WARP Level 1 — structural memory substrate**: git-warp-backed
  graph stores structural facts per commit. Directory tree, file,
  symbol, and commit nodes with containment edges and provenance
  links (touches, adds, changes, removes).
- **`graft_since`**: structural changes since a git ref — symbols
  added, removed, and changed per file with summary lines. Instant.
- **`graft_map`**: structural map of a directory — all files and
  their symbols in one call via tree-sitter.
- **`graft index` CLI**: manual WARP indexing trigger.
- **WARP indexer**: walks git history, parses files with tree-sitter,
  emits WARP patches. Handles nested symbols, file deletion,
  signature changes, unsupported language degradation.
- **Observer factory**: 8 canonical lens patterns for focused graph
  projections (file symbols, all symbols, directory files, etc.).
- **11 WARP invariants**: observer-only-access, materialization-
  deterministic, delta-only-storage, address-not-identity, and more.
- **`@git-stunts/git-warp` v16** + `@git-stunts/plumbing` deps.

## [0.3.5] - 2026-04-05

### Fixed

- **CI**: use `npx npm@latest` for OIDC trusted publishing — avoids
  self-upgrade breakage on Node 22's bundled npm.

## [0.3.4] - 2026-04-05

### Fixed

- **CI**: upgrade npm CLI to >=11.5.1 for OIDC trusted publishing.

## [0.3.3] - 2026-04-05

### Fixed

- **CI**: use `npm publish` instead of `pnpm publish` for OIDC
  provenance.

## [0.3.2] - 2026-04-05

### Added

- **`graft init`**: zero-friction project onboarding. Scaffolds
  `.graftignore`, adds `.graft/` to `.gitignore`, generates
  `CLAUDE.md` snippet instructing agents to prefer graft tools,
  and prints Claude Code hook config. Idempotent.
- **CI**: release workflow attaches npm tarball + SHA256SUMS to
  GitHub releases as downloadable assets.
- **CI**: npm publish via OIDC provenance (no secret needed).

### Changed

- **CLI bootstrap**: `bin/graft.js` resolves tsx from the package's
  own `node_modules`, so `graft init` works from any directory.
- **Docs**: regenerated README, GUIDE, BEARING, and VISION signposts.
- **package.json**: added `publishConfig`, `homepage`, `bugs`,
  `packageManager`, upgraded keywords for MCP/agent discovery.

### Fixed

- **CI**: removed pnpm version override that conflicted with
  `packageManager` field.

## [0.3.1] - 2026-04-05

### Changed

- **CI**: release workflow now publishes to npm via OIDC provenance.
- **Docs**: regenerated README, GUIDE, BEARING, and VISION signposts
  to reflect v0.3.0 features (12 tools, budget governor, reason codes).

## [0.3.0] - 2026-04-05

### Added

- **Budget-aware governor**: `set_budget(bytes)` declares a session
  byte budget. Thresholds tighten as budget drains — no single read
  may consume more than 5% of remaining budget. New `BUDGET_CAP`
  reason code. Budget info in receipts.
- **Explain tool**: `explain(code)` returns human-readable meaning and
  recommended action for any reason code.
- **Policy check middleware**: tools with `policyCheck: true` get
  automatic `evaluatePolicy` before the handler runs. Applied to
  `read_range`.
- **CachedFile value object**: immutable file snapshot bundles content,
  hash, outline, jump table, and actual metrics from a single read.
  Eliminates TOCTOU snapshot races by construction.
- **guardedPort() factory**: Proxy-based stream boundary guard wraps
  all methods on a port interface. One line to guard a whole port.
- **Receipt compression ratio**: `compressionRatio` field in receipts
  (returnedBytes / fileBytes). Instant context efficiency signal.
- **Diff summary lines**: each file in `graft_diff` output includes a
  one-line structural stat for quick triage.

### Fixed

- **Strict MCP argument validation**: Zod schemas now reject unknown
  keys at the MCP edge instead of silently stripping them.
- **run_capture log-write isolation**: filesystem failures when
  persisting capture logs no longer mask successful command output.
- **Cache-hit policy re-check**: `safe_read` now re-evaluates policy
  on cache hits, preventing stale cached data from bypassing refusals.

## [0.2.2] - 2026-04-04

### Added

- **Docker support**: run graft as an MCP server without installing
  Node. `docker run -i --rm -v "$PWD:/workspace" flyingrobots/graft`.
  Node 22 Alpine, non-root user.
- **Canonical JSON codec**: all JSON serialization uses deterministic
  sorted keys and compact output via `CanonicalJsonCodec`. Enables
  stable hashes and diffable logs. `JsonCodec` port for hexagonal
  compliance.

### Fixed

- **JSON serialization safety**: codec preserves `Date` and custom
  `toJSON` semantics, detects circular references, handles shared
  object references without false cycle detection.

## [0.2.1] - 2026-04-04

### Added

- **Value objects** (cycle 0016): OutlineEntry, JumpEntry, DiffEntry,
  OutlineDiff, and Tripwire converted from plain interfaces to frozen
  SSJS classes with constructor validation and private `_brand` fields.
  Completes SSJS P1 migration for all domain types.
- **PostToolUse hook for Read**: educates agents on context cost after
  large file reads, showing what safe_read would have returned and the
  savings in KB.
- **Shared hook utilities** (`src/hooks/shared.ts`): validated input
  parsing, stdin reader with 1 MB size guard, safe relative path
  resolution, and `runHook` harness with full stack trace logging.
- **18 project invariants** documented in `docs/invariants/`.

### Fixed

- **Trim-and-validate**: value object constructors trim names before
  validation, preventing whitespace-only strings from passing as valid.
- **Input validation**: hooks now validate JSON structure at runtime
  instead of using unsafe `as` type assertions.
- **Path traversal guard**: hooks reject file paths outside the project
  `cwd` (passes through to native Read instead of evaluating policy on
  arbitrary paths).
- **UTF-8 safety**: stdin reader accumulates raw buffers before decoding
  to prevent multi-byte character corruption at chunk boundaries.
- **Stack traces**: hook error handler logs `err.stack` instead of
  `err.message` for debuggability.
- **Node engine**: bump minimum to `>=20.11.0` for `import.meta.dirname`
  support (used across test suite and eslint config).

## [0.2.0] - 2026-04-03

### Changed

- **Server decomposition** (cycle 0010): split 541-line MCP server
  god file into focused modules. `server.ts` is now 110 lines of pure
  registration and plumbing. New modules:
  - `metrics.ts` — `Metrics` class replaces 6 loose counters
  - `cache.ts` — `Observation` class + `ObservationCache` with
    `isStale()`, `touch()`, `record()`, `check()`, `get()`
  - `receipt.ts` — `buildReceiptResult()` with stabilization loop
  - `context.ts` — `ToolContext` interface + `ToolHandler` type
  - `tools/*.ts` — 9 files, one per tool handler (state.ts has both
    save + load)
- **FileSystem port** (cycle 0011): hexagonal compliance — core logic
  no longer imports `node:fs` directly. New `FileSystem` interface in
  `src/ports/filesystem.ts` with Node adapter in `src/adapters/node-fs.ts`.
  All operations and metrics use the port; testable with mock filesystems.
- **Outline quality audit** (cycle 0012): 7 real-world fixture files,
  40 test assertions proving outline extraction works on React
  components, Express routers, barrel files, god classes, dense
  generics, and decorated classes.

### Added

- **Arrow function export extraction**: `export const fn = () => {}`
  now gets `kind: "function"` with parameter/return type signature
  instead of generic `kind: "export"`.
- **Enum extraction**: `enum` declarations appear in outlines with
  `kind: "enum"`.
- **Re-export extraction**: named, type, and wildcard re-exports
  now appear in outlines. Barrel files are no longer invisible.
- **Claude Code hooks** (cycle 0015): PreToolUse hook blocks banned
  files (secrets, binaries, lockfiles, `.graftignore` matches).
  PostToolUse hook educates agents on context cost after large file
  reads, suggesting `safe_read` as an alternative.

### Fixed

- **Byte metrics**: receipt builder now uses `Buffer.byteLength()`
  instead of `text.length` for returnedBytes and cumulative byte
  accounting. Was counting UTF-16 code units as bytes.
- **Path traversal guard**: all path-accepting tools now use
  `ctx.resolvePath()` which rejects relative paths that escape the
  project root via `..` segments.
- **Doctor thresholds drift**: doctor tool now imports
  `STATIC_THRESHOLDS` from policy instead of hardcoding values.
- **run_capture tail validation**: clamp tail to minimum 1 to prevent
  zero/negative values from producing undefined behavior.
- **safe_read result.actual guard**: check `result.actual !== undefined`
  before using it for cache recording (actual is optional on error
  projections).

## [0.1.0] - 2026-04-03

### Added

- **Policy engine**: dual thresholds (150 lines + 12 KB), 5 ban
  categories (binary, lockfile, minified, build output, secret),
  `.graftignore` support, session-depth dynamic caps (20/10/4 KB).
- **Parser**: tree-sitter WASM outline extraction for JS/TS with
  jump tables, signature bounding, and broken-file recovery.
- **Session tracker**: 4 tripwires (SESSION_LONG, EDIT_BASH_LOOP,
  RUNAWAY_TOOLS, LATE_LARGE_READ) with session depth reporting.
- **Metrics logger**: NDJSON decision logging with retention/rotation.
- **Operations**: safe_read, file_outline, read_range, state_save/load.
- **MCP server**: all 8 Phase 1 commands as MCP tools over stdio,
  session tracking (tripwires + dynamic caps automatic), doctor and
  stats tools. Entry point at `src/mcp/stdio.ts`.
- **Re-read suppression**: session-level observation cache — second
  read of an unchanged file returns cached outline instead of
  re-reading. Tracks readCount, estimatedBytesAvoided, lastReadAt.
  Works for both safe_read and file_outline. Stats includes
  totalCacheHits and totalBytesAvoidedByCache.
- **Receipt mode**: every MCP response includes a `_receipt` block
  with sessionId, monotonic seq, projection, reason, fileBytes,
  returnedBytes, and cumulative counters (reads, outlines, refusals,
  cacheHits, bytesReturned, bytesAvoided). Blacklight can grep API
  transcripts to prove graft works.
- **Changed-since-last-read**: when a file changes between reads,
  graft returns a structural diff (added/removed/changed symbols)
  alongside the new outline. New `changed_since` MCP tool for
  explicit delta queries without triggering a full safe_read.
- Now 16 machine-stable reason codes — added `REREAD_UNCHANGED`
  (cycle 0003) and `CHANGED_SINCE_LAST_READ` (cycle 0005).
- **Structural git diff** (`graft_diff`): symbol-level diff between
  any two git refs. Uses `git rev-parse --verify` + `git cat-file -e`
  for stable ref/object detection.
- **run_capture implemented**: tee shell output to log file, return
  last N lines. Full output at `.graft/logs/capture.log`.
- **MCP tool descriptions**: all 10 tools have agent-facing
  descriptions in their schema for discovery via `listTools`.
- **bin/graft.js**: CLI entry point for `npx @flyingrobots/graft`.
- 16 machine-stable reason codes.
- 227 tests across 20 test files.
- 7 cycles completed, 3 legends (CORE, WARP, CLEAN_CODE).

### Fixed

- **Diff path policy check**: both `safe_read` and `changed_since`
  now run `evaluatePolicy` before returning structural data,
  preventing leaks if policy rules change after initial observation.
  Note: `safe_read` always evaluates policy; `changed_since` was
  added in this release and now also evaluates policy.
- **Nested symbol diff**: classes/interfaces now recursively diff
  children. A method added inside a class shows as a changed class
  with a childDiff detailing the nested change.
- **Snapshot race**: diff and changed_since paths now use
  extractOutline with the already-read content instead of
  re-reading the file via fileOutline.
- **Pre-push hook**: parses stdin for the remote ref being pushed to
  instead of checking the local branch name.
- **oldSignature consistency**: DiffEntry.oldSignature now uses the
  same entrySignature fallback (name when no signature) as the
  comparison logic.
- **Stale lastReadAt**: diff responses now return the updated
  timestamp from the observation cache instead of the old one.
- **Dead DiffEntry fields**: removed unused start/end from DiffEntry.
- Add `@types/node` and `@types/picomatch` (required by TypeScript 6).
- Fix session-depth table in design doc ("Messages Remaining" →
  "Messages Elapsed").
