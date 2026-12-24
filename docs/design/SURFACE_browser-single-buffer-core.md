---
title: "Browser-safe single-buffer core"
legend: SURFACE
cycle: SURFACE_browser-single-buffer-core
---

# Browser-safe single-buffer core

Issue: flyingrobots/graft#545 (scope widened from a highlight subpath on
2026-12-07; the issue body keeps the original text under a dated amendment).
Parked follow-up for repository-level code: flyingrobots/graft#547.

## Hill

A browser host (Jim's web build) imports `@flyingrobots/graft/browser` and gets
every single-buffer API (parser, structured buffer, syntax spans and classes,
diagnostics, outline and symbols, folding, selection, rename preview, diff) with
no Node-only import and with wasm it supplies itself.

## Decisions

- Subpath `./browser`, built from `src/browser/index.ts`. The root entry point is
  unchanged in behavior and exports.
- Three API classes, from the jim-editor import inventory on #545: (a)
  single-buffer, in the subpath; (b) repository-level (`createRepoLocalGraft`,
  workspace, history), out, parked as #547; (c) process/CLI providers, out.
  CLI providers stay injectable (`ambyteProjector`, `proseProjector`).
- Parser wasm is injectable: `configureParserWasm({ runtime?, languages })`, each
  source a URL string, `URL`, bytes, or a function returning one of those. With
  no configuration, Node keeps loading the bundled grammars exactly as before
  (`import.meta.resolve` instead of `createRequire`; no Node import remains in
  `src/parser/runtime.ts`). With injection, only the supplied languages load;
  an unsupplied grammar yields the existing `UNSUPPORTED_LANGUAGE` posture, not
  a throw. Configuring after loading started throws.
- The syntax-class mapping and span collection moved, unchanged, from
  `structured-buffer-query.ts` into `src/highlight/syntax-classes.ts` so both
  entry points run the same code. `createStructuredBuffer` and
  `createProjectionBundle` moved to `src/api/structured-buffer-factory.ts`, and
  the root entry re-exports them.
- `GRAFT_VERSION` is not exported from the subpath: it is read from
  `package.json` with `createRequire`.
- `web-tree-sitter` 0.20.x contains guarded `require("fs")` and
  `require("path")`; a browser bundler stubs them. The bundling test pins that
  these are the only external imports and that they come from `web-tree-sitter`.

## Acceptance criteria

- A browser-target esbuild bundle of the subpath succeeds, with no Node
  built-ins and none of bijou, git-warp, plumbing, the MCP SDK.
- Every (a) API returns results identical to the existing API on Rust,
  TypeScript (valid and broken), Python, JSON and an unsupported file, in a fresh
  process that loads only the subpath with injected wasm bytes.
- Rust span parity between `collectSyntaxSpans` and `StructuredBuffer`.
- The root entry point passes its existing suite unchanged.

## Non-goals

Repository-level features, CLI-backed providers, publishing to npm, jim-editor
adoption (follow-up there).

## Retro

The riskiest change is `parser/runtime.ts`; the full unit suite and the release
surface test cover it. Open item: the runtime `locateFile` URL path is exercised
only through bytes in tests; a real browser run belongs to jim-editor's adoption.
