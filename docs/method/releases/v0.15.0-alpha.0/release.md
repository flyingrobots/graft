# Release v0.15.0-alpha.0

## Scope and version

This is a prerelease of the next minor version, published on the npm dist-tag
`alpha`. `latest` stays at `0.14.0`. It contains everything under `Unreleased`
in `CHANGELOG.md` since `0.14.0`, with three changes that matter to library
consumers:

- the browser-safe single-buffer subpath `@flyingrobots/graft/browser` (#545);
- syntax spans for Rust, Python and Go that include comments, strings, numbers
  and keywords (#549);
- a release workflow that publishes prerelease versions to a non-`latest`
  dist-tag and marks the GitHub release as a prerelease (#550).

The minor version follows Graft's pre-1.0 policy: the subpath is a new
semver-public path, and the public API contract now lists two paths, the root
and `./browser`. The root exports and the command names are unchanged. The
`alpha` identifier says the release is for early consumers, chiefly Jim's web
build, and is not a recommendation for general installs. A later `0.15.0` will
follow when the prerelease has been exercised.

## Users and migration

No migration is required for existing users of the root entry point.

Browser consumers import `@flyingrobots/graft/browser`, call
`configureParserWasm({ runtime, languages })` with their own wasm sources, then
`ensureParserReady()`. Only the supplied languages load.

Host requirement: the root entry point now resolves its bundled grammars with
`import.meta.resolve`, which Node provides from 20.6 and later. The package
`engines` field (Node 20.11 or later) already satisfies this. A host that lacks
`import.meta.resolve`, such as some VM-module test runners, must call
`configureParserWasm` with explicit sources; otherwise the parser reports a
configuration error that names the missing function.

Install with `npm install @flyingrobots/graft@alpha` or pin
`@flyingrobots/graft@0.15.0-alpha.0`.

## Gates

Follow the [release runbook](../../release-runbook.md): release-prep PR to
`main`, sequential local preflight, a packed-tarball check on Node 20.11, merge,
then the tag on that `main` commit. GitHub Actions owns publication, and this is
the first run of the prerelease path added in #550, so each job is inspected
directly. If any job fails, stop; no manual publish.

The [verification witness](verification.md) records each result.

## Deferred

The pluggable store for repository-level Graft (#547) and OPFS-backed durable
history are not part of this release. Syntax coverage for other grammars beyond
Rust, Python and Go, and keywords such as Rust `crate` and Go `nil`, are
follow-ups.
