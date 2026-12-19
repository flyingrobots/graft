# Graft

**A context governor for coding agents.** Graft enforces read policy so agents consume the smallest structurally correct view of a codebase instead of dumping raw files into their context window.

[![npm version](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Graft demo](./docs/assets/graft.svg)

AI coding agents read files the same way a first-year developer does: grab the whole thing, every time. A 2,000-line module goes straight into the context window. So does the lockfile. So does the compiled output. So does the `.env`.

Graft sits between your agent and your repository to fix that automatically:

1. **Governed Reads & Edits** — Returns full content for small files, Tree-Sitter AST outlines + jump tables for large ones, and hard refusals for secrets, binaries, lockfiles, and build output. Every response carries a metered `_receipt` (bytes returned, bytes avoided, budget remaining, tripwires).
2. **Structural Code Intelligence (WARP)** — Indexes symbols, imports, qualified references, and commit history into isolated sidecar graphs (never touching your repo's `.git` refs) to answer symbol-level blame, churn, dead symbols, refactor difficulty, test coverage, and breaking-change PR reviews.
3. **Between-Commit Causal Activity** — Tracks reads, staged subsets, git transitions, and concurrent agent handoffs between commits so sessions stay resumable and auditable.
4. **Three Native Surfaces** — Use Graft as an **MCP server** (repo-local or shared multi-repo daemon), a **CLI / `git graft` subcommand**, or an **in-process TypeScript library** (including a dirty-buffer `StructuredBuffer` API for editors and browsers).

---

## Quick Start (30 seconds)

```bash
# 1. Bootstrap a repo (.graftignore, agent instructions, optional client hooks/MCP config)
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Try a governed read or structural review right from the CLI
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct review --base main

# 3. Start the MCP server (repo-local stdio, or shared multi-repo daemon)
npx @flyingrobots/graft serve
npx @flyingrobots/graft serve --runtime daemon

```

> **Tip:** Running `npx @flyingrobots/graft` with no arguments on a non-TTY pipe automatically enters `serve` mode for MCP clients. Installing globally also exposes `git graft` (e.g., `git graft enhance --since main`).

---

## What a Governed Read Looks Like

When an agent calls `safe_read` on a file over the threshold (150 lines or 12 KB, tightened automatically as session depth grows or budget shrinks), Graft returns an AST outline instead of raw source — plus a self-accounting receipt:

```json
{
  "path": "src/policy/evaluate.ts",
  "projection": "outline",
  "reason": "OUTLINE",
  "outline": [
    {
      "name": "evaluatePolicy",
      "kind": "function",
      "exported": true,
      "signature": "(input: PolicyInput, options?: PolicyOptions): PolicyResult"
    }
  ],
  "jumpTable": [
    { "name": "evaluatePolicy", "start": 96, "end": 179 }
  ],
  "estimatedBytesAvoided": 4820,
  "_receipt": {
    "tool": "safe_read",
    "projection": "outline",
    "fileBytes": 5412,
    "returnedBytes": 592,
    "compressionRatio": 0.109,
    "cumulative": {
      "reads": 4,
      "outlines": 3,
      "refusals": 1,
      "bytesAvoided": 41280
    }
  }
}

```

From there, the agent drills in surgically with `read_range` or `code_show`, checks `changed_since` on re-reads, and queries `knowledge_map` to see what it has already observed and which files went stale on disk.

---

## Capabilities at a Glance

| Area | What it does | Key MCP tools / CLI commands |
| --- | --- | --- |
| **Context Governor** | Enforces bans (`.env`, `.pem`, lockfiles, binaries, `dist/`, `.graftignore`), strict UTF-8 checks, session-depth caps (`20 KB → 10 KB → 4 KB`), 5% per-read budget limits, and readability-horizon fallback | `safe_read`, `read_range`, `changed_since`, `knowledge_map`, `set_budget`, `explain` (`graft read ...`) |
| **Governed Writes & Shell** | Policy-checked exact replacement edits with session drift warnings; secret-scrubbed bounded shell capture | `graft_edit`, `run_capture` (`graft diag capture`) |
| **Navigation & References** | Tree-Sitter outlines, directory maps, symbol lookup, and scope-aware qualified reference resolution across TS/JS, Python, Rust, and Go | `file_outline`, `graft_map`, `code_show`, `code_find`, `code_refs`, `graft_import_diagnostics` (`graft symbol ...`) |
| **Structural History & Review** | Symbol-level diff, log, blame, churn, dead-symbol detection, export-surface diffs, refactor difficulty (`curvature × friction`), structural test coverage, AST sludge scan, and zero-noise PR review | `graft_diff`, `graft_since`, `graft_log`, `graft_blame`, `graft_churn`, `graft_difficulty`, `graft_dead_symbols`, `graft_exports`, `graft_review`, `graft_test_coverage`, `doctor` (`graft struct ...`, `graft review`, `git graft enhance`) |
| **Session & Causal Activity** | Tripwires (`SESSION_LONG`, `EDIT_BASH_LOOP`, `RUNAWAY_TOOLS`, `LATE_LARGE_READ`), bookmarks, between-commit activity windows, and explicit handoff/continuation | `activity_view`, `causal_status`, `causal_attach`, `state_save`, `state_load`, `stats` (`graft diag activity`, `graft diag local-history-dag`) |
| **Multi-Repo Daemon** | Shared same-user Unix-socket daemon with workspace authorization, per-call `cwd` routing, fair interactive/background job scheduling, child worker pools, and persistent repo monitors | `workspace_*`, `daemon_*`, `monitor_*` (`graft daemon`, `graft daemon status`, `graft daemon inspect`) |

**Supported languages:** TypeScript, TSX/JSX, JavaScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML (Tree-Sitter WASM), plus Markdown outlines and XML/SVG syntax spans.

---

## How Hooks & Storage Work

* **Editor / Agent Hooks (`--write-claude-hooks`)**: Installs `PreToolUse` and `PostToolUse` hooks for `Read`. Banned files and oversized code reads are blocked before entering context and redirected to Graft's bounded tools; any oversized read that slips through gets a post-read byte-savings reminder.
* **Zero-Pollution Graph Storage**: Structural history is stored in private bare sidecar repos under `~/.graft/graphs/` (relocatable via `GRAFT_ROOT_PATH`), strictly isolated from your source worktree and `.git` directory.

---

## Three Entry Points

### 1. CLI & `git graft`

```bash
graft read outline src/server.ts
graft symbol difficulty evaluatePolicy
graft struct churn --limit 10
graft struct dead-symbols --limit 20
graft struct test-coverage --src src --tests test
graft review --base main
graft doctor --sludge
graft daemon status

```

Every command supports `--json` for scripting.

### 2. MCP Server (Repo-Local or Daemon)

* **Repo-local (`graft serve`)**: Zero setup for single-repo sessions; the current working directory is the workspace.
* **Daemon-backed (`graft serve --runtime daemon`)**: One persistent local daemon across worktrees and repos. Pass `cwd` on routed tools (`safe_read`, `code_show`, `graft_diff`, etc.) to target any worktree without rebinding, or manage persistent background indexers with `monitor_start`.

See [docs/SETUP.md](https://www.google.com/search?q=./docs/SETUP.md) for Claude Code, Cursor, Codex, and Continue setup.

### 3. Programmatic TypeScript API

Embed governed reads, in-process MCP tool calls, or dirty-buffer editor projections directly without spawning a subprocess:

```ts
import {
  createRepoWorkspace,
  createProjectionBundle,
  ensureParserReady,
} from "@flyingrobots/graft";

// Governed repo read (same policy + observation cache, no MCP transport)
const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const read = await workspace.safeRead({ path: "src/app.ts" });

// Viewport-aware syntax + outline bundle for live editor buffers
await ensureParserReady();
const bundle = createProjectionBundle("src/app.tsx", liveBufferText, {
  viewport: { start: { row: 0, column: 0 }, end: { row: 80, column: 0 } },
});

```

Browser-only buffer projections are available via `@flyingrobots/graft/browser` (with no Node-only imports), and pluggable projection providers (e.g., prose and compiler IR bridges) are supported via `createProjectionProviderRegistry` — see [docs/public-api.md](https://www.google.com/search?q=./docs/public-api.md).

---

## Documentation

* **Getting Started:** [Guide](https://www.google.com/search?q=./GUIDE.md) · [Editor & MCP Setup](https://www.google.com/search?q=./docs/SETUP.md) · [CLI Reference](https://www.google.com/search?q=./docs/CLI.md) · [MCP Reference](https://www.google.com/search?q=./docs/MCP.md)
* **Deep Dives:** [Technical Teardown](https://www.google.com/search?q=./docs/TECHNICAL_TEARDOWN.md) · [Architecture](https://www.google.com/search?q=./ARCHITECTURE.md) · [Advanced Guide](https://www.google.com/search?q=./ADVANCED_GUIDE.md) · [Public API Contract](https://www.google.com/search?q=./docs/public-api.md) · [Capability Matrix](https://www.google.com/search?q=./docs/three-surface-capability-matrix.md)
* **Security & Provenance:** [Security Model](https://www.google.com/search?q=./docs/strategy/security-model.md) · [Causal Provenance](https://www.google.com/search?q=./docs/strategy/causal-provenance.md)
* **Contributing:** [GitHub Issues](https://github.com/flyingrobots/graft/issues) · [Method](https://www.google.com/search?q=./METHOD.md) · [Vision](https://www.google.com/search?q=./docs/VISION.md)
