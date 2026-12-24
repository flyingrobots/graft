---
title: "Serial grammar loading"
legend: PLATFORM
cycle: PLATFORM_serial-grammar-load
---

# Serial grammar loading

Issue: flyingrobots/graft#559. Blocks the `0.15.0-alpha.0` release (#551).

## Hill

`ensureParserReady()` from the root entry succeeds on Node 20.11, the minimum
`engines` declares, with the default bundled grammars.

## Cause

`loadParserRuntime` loaded every grammar with `Promise.all`. With
`web-tree-sitter` 0.20.8, concurrent `Parser.Language.load` calls race on Node
20.11.1: `Error: bad export type for tree_sitter_<lang>_external_scanner_create:
undefined`. Node 22 does not show it. The published 0.14.0 has the same bug.

## Decisions

- Grammars load one at a time inside `loadParserRuntime`. The runtime is
  already single-flight (one shared promise), so this is the whole queue.
- `./browser` re-exports the same runtime, so it shares the fix. It was not
  failing only because callers inject few languages; a caller injecting many
  would have hit the same race.
- Cost: serial loading is not slower in practice (see Retro).

## Acceptance criteria

- A unit test asserts grammars load with peak concurrency 1 and every
  supported language loads once. It failed before the fix on every Node.
- `scripts/check-packed-parser.ts` installs the packed tarball into a clean
  project and runs `ensureParserReady()` from the root entry and from
  `./browser` with injected bytes. CI runs it on Node 20 and 22.

## Non-goals

Upgrading `web-tree-sitter`, changing which grammars are bundled, lazy loading.

## Retro

Evidence from the packed-tarball check (single runs, not a benchmark):

| Node | Before the fix, root entry | After the fix, root entry | `./browser` after |
| --- | --- | --- | --- |
| 20.11.1 | fails: bad export type for `tree_sitter_javascript_external_scanner_create` | 287 to 330 ms | 24 to 27 ms |
| 22.23.1 | 551 and 723 ms | 283 to 344 ms | 24 to 26 ms |

Times cover importing the entry plus `ensureParserReady()`. Serial loading is
no slower than concurrent loading on Node 22, since wasm instantiation is
CPU-bound on one thread. No follow-on debt.
