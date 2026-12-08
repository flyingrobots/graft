# Public API Contract

This document defines the semver-public package surface for
`@flyingrobots/graft`.

## Supported Module Path

The semver-public JavaScript module paths are a finite, documented set, and
these are all of them:

```ts
import { ... } from "@flyingrobots/graft";
import { ... } from "@flyingrobots/graft/browser";
```

`@flyingrobots/graft/browser` is the browser-safe single-buffer core: the
buffer-native editor surface below minus the Node-only and process-backed
parts. It imports no Node built-ins, git-warp, plumbing, the MCP SDK or Bijou.
It exports `StructuredBuffer`, `createStructuredBuffer`,
`createProjectionBundle`, `ensureParserReady`, `isParserReady`,
`configureParserWasm`, `ParserWasmSources`, language detection,
`createProjectionProviderRegistry`, `createProjectionProfileResolver`,
`classifyLeaf`, `collectSyntaxSpans` and the structured-buffer types. Both
syntax functions take an optional trailing language (`"rust"`, `"python"`,
`"go"`); without it they apply the TypeScript-family rules, so pass the buffer's
format to match `StructuredBuffer.syntaxSpans()`. It
excludes repository-level APIs (`createRepoLocalGraft`, workspaces) and the CLI
projection providers; pass your own `ambyteProjector` or `proseProjector`.
Call `configureParserWasm({ runtime, languages })` once, before
`ensureParserReady()`, with URLs, `URL`s or bytes for `tree-sitter.wasm` and the
grammars you need. Your bundler must stub `fs` and `path`, which
`web-tree-sitter` requires behind a Node-only guard.

The parser runtime is one instance per process, shared by both entry points.
In a Node process that also uses the root entry point, do not call
`configureParserWasm` with a subset of grammars: files in the omitted languages
then report `UNSUPPORTED_LANGUAGE` for every caller. The structured-buffer types
that `./browser` re-exports (`export type *`) are part of its semver contract.

Deep imports into `src/`, `dist/`, or other package-internal paths are
not public contract. If external code imports those paths, it is opting
into implementation churn.

## Public Surface Families

The root package exposes five public families plus metadata.

### Read-only Daemon Inspection

`inspectDaemon({ socketPath, request? })` reads `GET /inspect/v1` over the
explicit local Unix socket or Windows named pipe. `request` accepts one exact
`sessionId`, `workspaceId` (worktree ID), or `repoId`, plus `limit: 1..100`.
Optional fields explicitly set to `undefined` are omitted from the wire request;
they do not select an identity named `undefined` or override the default limit.
No workspace lookup, MCP connection, or daemon startup is performed. Empty or
non-local socket addresses are refused. The function returns
`Promise<InspectionResult>` with `status: ok | no_daemon | unsupported |
observation_failed`, the invoking `clientVersion`, and either an `observation`
or stable `reason`. It is intentionally an operator API, not an expansion of
workspace-scoped MCP authority.

The public `InspectionRequest`, `InspectionObservation`, `InspectionResult`,
and `InspectDaemonOptions` types and `inspectionRequestSchema`,
`inspectionObservationSchema`, and `inspectionResultSchema` validators expose
the versioned contract. The loaded daemon version and incarnation are inside
the observation; they are independent of the client version and schema version.
See [CLI inspection semantics and bounds](./CLI.md) for collection scope,
consistency, unavailable index evidence, and historical counter interpretation.

This API requires no parser initialization and has a bounded five-second read
deadline and 512 KiB response limit. Unknown endpoint/schema, disconnect,
invalid/unsafe response, and no daemon are explicit results. There is no
weaker fallback or mutation surface. An `ok` observation can contain partial or
unavailable sections; consumers must inspect completeness before making a
negative claim. Capture age never establishes source currency.

### 1. Direct Repo-Local Integration

These are the preferred direct typed surfaces for in-process
integration:

- `createRepoWorkspace(...)`
- `RepoWorkspace`
- `ObservationCache`
- `CreateRepoWorkspaceOptions`
- `RepoWorkspace*Result` exported result types

Use this family when a host app wants governed repo-local reads without
MCP transport receipts.

### 2. Buffer-Native Editor Integration

These are the preferred direct typed surfaces for dirty-buffer editor
work:

- `createStructuredBuffer(...)`
- `createProjectionBundle(...)`
- `CreateStructuredBufferOptions`
- `CreateProjectionBundleOptions`
- `StructuredBuffer`
- `ProseProjectionProvider`
- `createColorfulCliProseProjector(...)`
- `COLORFUL_CLI_MINIMUM_VERSION`
- `createProjectionProviderRegistry(...)`
- `ProjectionProviderRegistryError`
- exported `ProjectionProvider*` registry, registration, resolution, and
  binding types
- `createProjectionProfileResolver(...)`
- `ProjectionProfileResolverError`
- exported `ProjectionProfile*`, `ProjectionRoute*`,
  `ResolvedAuthorityContext`, and `ProjectionRoutingFailure*` types
- `AmbyteProjectionProvider`
- `AmbyteProjectionError`
- `createAmbyteCliProjectionProvider(...)`
- exported `Ambyte*Projection*` request, result, slot, compiler-context,
  target-settings, status, and failure types
- deprecated aliases `EdictProjectionProvider`, `EdictProjectionError`,
  `createEdictCliProjectionProvider(...)`, and the `Edict*Projection*` types,
  which are the same functions, classes, and types as their Ambyte names and
  stay exported for at least one minor release
- `ensureParserReady(...)`
- `WarmProjectionBasis`
- `WarmProjectionBundleResult`
- exported `Buffer*`, `Syntax*`, `Fold*`, `Selection*`, `Rename*`,
  `SemanticSummary*`, and related structured-buffer result/value types

Use this family when a host app wants editor-native parsing, spans,
rename previews, and diff/mapping on unsaved text.

Tree-sitter grammar loading is async and lazy. Hosts that need full
parser-backed results from the synchronous `StructuredBuffer` surface
should call `await ensureParserReady()` during their own startup or
before constructing JavaScript, TypeScript, Rust, or GraphQL buffers. If
they do not, the sync buffer surface remains non-throwing and returns
partial, parser-unavailable results until the lazy runtime has warmed.

Warm buffer results carry explicit basis identity when the caller
provides it. Single-buffer queries expose `basis`; comparison-style
results expose `fromBasis` / `toBasis`. That lets hosts compare the
projection basis they received against the editor's current head/tick
truth.

For hosts that want one coherent warm-layer payload instead of several
feature-specific calls, `createProjectionBundle(...)` and
`StructuredBuffer#projectionBundle(...)` return syntax spans,
diagnostics, fold regions, outline, and explicit bundle-level parse
status over one known editor head.

`CreateStructuredBufferOptions` and `CreateProjectionBundleOptions` also
accept `proseProjector`. This optional port lets a host project prose into
the same syntax/outline bundle shape as parser-backed source files. Graft
ships `createColorfulCliProseProjector(...)` for the Colorful
`colorful.syntax/v1` contract as emitted by `colorful >= 0.2.1`; it shells out
through a supplied `ProcessRunner`, validates source and vocabulary hashes, and
returns `format: "prose"` for supported `.txt` buffers. Without a projector, or
without a compatible `colorful` CLI, text files keep the explicit
`UNSUPPORTED_LANGUAGE` result.

`CreateStructuredBufferOptions` and `CreateProjectionBundleOptions` also
accept `ambyteProjector` (deprecated alias `edictProjector`). This optional port lets a host project dirty `.edict`
buffers through Ambyte's public JSONL `project` operation without writing the
buffer to disk. Graft ships `createAmbyteCliProjectionProvider(...)`, which
shells out through a supplied `ProcessRunner`, sends source text on stdin, and
maps Ambyte syntax byte offsets into normal Graft row/column spans. The Ambyte
bundle preserves compiler diagnostics plus Core and Target IR projection slots
with explicit `not_requested`, `available`, `blocked`, and `failed` states.
Without an Ambyte projector, `.edict` buffers are still recognized and report
`PROJECTION_PROVIDER_UNAVAILABLE`; Graft does not execute Echo or admit
bundles.

Hosts that prefer registry-based routing can pass `projectionRegistry`, created
with `createProjectionProviderRegistry(...)`. The current public provider
binding routes Ambyte projections; future provider bindings can extend the same
registry shell without adding one top-level buffer option per language. Registry
entries bind a language id, one or more file extensions, and a language-specific
provider binding. Routing is case-insensitive for extensions, and the optional
`language` field on buffer options lets synthetic dirty buffers route without
pretending that the path exists on disk. Blank language ids are treated as
absent. The direct `ambyteProjector` option (and its deprecated alias `edictProjector`) remains supported and takes
precedence for `.edict` buffers; the registry does not normalize
language-specific payloads into an Ambyte-shaped model.

Hosts preparing profile-aware projection can create a
`ProjectionProfileResolver` with `createProjectionProfileResolver(...)`. The
resolver accepts an already-parsed in-memory profile config, computes
deterministic `profileDigest` and `routingDigest` review strings, and resolves
dirty-buffer names through explicit profile override, project route globs, or
extension fallback. Blank profile overrides are treated as absent, unknown
profiles and ambiguous route matches return structured routing failures, and
route-only changes move only `routingDigest`. Resolver config rejects lossy
digest preimages, sparse option arrays, fallback/profile language mismatches,
negated route globs, and malformed fallback file extensions. Profile digests
preserve JSON option keys named `__proto__` and are independent of semantic
extension declaration order using locale-free code-point comparison. This
resolver does not read `graft.projections.toml` or interpret Wesley SDL,
descriptor, Echo, Ambyte, or Colorful semantics.

`CreateStructuredBufferOptions` and `CreateProjectionBundleOptions` also accept
`projectionProfileResolver` and optional `profile`. When a resolver is supplied,
Graft resolves authority before provider invocation and includes an authority
slot on `WarmProjectionBundleResult`: `not_configured`, `resolved`, or
`failed`. Resolved slots carry the selected profile id, profile digest, optional
routing digest, provider id, language id, resolution source, and semantic
extension identities. Failed slots preserve the resolver's structured routing
failure and skip provider invocation. Registry-routed providers receive the
same resolved authority context as optional request metadata. This is routing
and support context only; Graft still does not interpret Wesley SDL or execute
target runtimes.

### 3. Tool Bridge Surface

These exports are public, but they are bridge-shaped around Graft’s tool
contract rather than the preferred typed application services:

- `createRepoLocalGraft(...)`
- `callGraftTool(...)`
- `parseGraftToolPayload(...)`
- `MCP_TOOL_NAMES`
- `McpToolName`
- `McpToolResult`

Use this family when a host wants direct in-process access to the same
tool model used by MCP without paying transport overhead.

### 4. Host / Runtime Surface

These exports are public advanced host surfaces for embedding Graft
itself:

- `createGraftServer(...)`
- `startStdioServer(...)`
- `startDaemonServer(...)`
- `ensureGitVersionSupportsGraft(...)`
- `CreateGraftServerOptions`
- `GraftServer`
- `StartDaemonServerOptions`
- `GitVersion`
- `GitVersionGuardOptions`

Use this family when a host needs to boot or embed Graft runtimes,
rather than call repo-local or buffer-local services directly.
`ensureGitVersionSupportsGraft(...)` is an additive host guard for
checking that the installed Git supports the plumbing features Graft
runtimes require.
When `startDaemonServer(...)` is given an `env`, that environment's
`GRAFT_ROOT_PATH` decides its default state directory and, on Windows, its
default pipe name; the host process's own environment is not consulted for
either.

`CreateGraftServerOptions` and `StartDaemonServerOptions` accept an optional
`graphRoot`. It selects the parent directory for Graft-owned WARP sidecars and
defaults to `<graft root>/graphs`: `GRAFT_ROOT_PATH/graphs`, or
`~/.graft/graphs` while that is unset. When the options also carry an `env`,
that environment's `GRAFT_ROOT_PATH` decides the default. This is an advanced storage-location override,
not permission to place WARP state in a source repository. The effective root
must be non-empty and is resolved to its real path when the server or pool is
built, so a root reached through a symlink alias works. It must be disjoint
from both the source worktree and its common Git directory. Sidecar
location resolution fails before creating storage when those conditions are
not met. The field is an additive public option, not yet released; no root export was
removed or renamed.

### 5. Metadata

- `GRAFT_VERSION`
- `GRAFT_MINIMUM_GIT_VERSION`

These are public for version introspection and host diagnostics.

## What Is Not Public Contract

The following are not semver-public:

- deep imports into `src/**`
- deep imports into `dist/**`
- unexported implementation modules
- incidental file layout outside the documented root export families

The root package export surface is public. The implementation tree is
not.

## Stability Policy

Graft is still pre-1.0. That means the public API can change between
minor versions, but those changes must still be treated as externally
meaningful and reviewed explicitly.

Release classification rules:

- additive root exports or additive public option/result fields:
  release-worthy and normally `minor`
- bug fixes or hardening with no intended public API change: normally
  `patch`
- removing, renaming, or incompatibly changing documented root exports,
  option types, result types, or documented semantics: breaking change;
  after `1.0` this is `major`, and before `1.0` it must still be called
  out explicitly in the release packet and user-facing notes

For bridge-shaped outputs that remain schema-backed, the versioned
output schema contract still applies. `callGraftTool(...)` does not make
schema changes invisible just because the call stays in-process.

## Release Review Rule

Any release that changes the documented public API must answer these
questions explicitly:

- what public root exports changed
- whether the change is additive or breaking
- whether migration guidance is required for integrators

If a change does not affect the documented public API, it should be
classified as internal refactor or internal hardening instead.
