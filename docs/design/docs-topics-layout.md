---
title: "Design packet — docs/topics layout"
---

# Design packet: docs/topics layout

This packet proposes that Graft's user documentation move into `docs/topics/<topic>/` pages, each paired with a `test-plan.md` ledger, with a docs check that fails on broken links and unlisted pages. It is a plan only: no page moves or changes in this packet's pull request. Implementation tasks are filed from it. It closes [flyingrobots/graft#318](https://github.com/flyingrobots/graft/issues/318).

Status: draft for review, written 2026-12-05 against `main` at `1a9b4dc5`. A human editorial pass and a target-reader review have not happened. The page assignments in [section 4](#4-proposed-layout-and-page-mapping) come from page titles, headings and the existing entry tables in `README.md` and `docs/design-system/README.md`. The source pages were not read line by line, so each move task re-confirms its assignment.

## Contents

- [1. Hill](#1-hill)
- [2. Why now](#2-why-now)
- [3. Model: agent-hub](#3-model-agent-hub)
- [4. Proposed layout and page mapping](#4-proposed-layout-and-page-mapping)
- [5. Pages that stay as records](#5-pages-that-stay-as-records)
- [6. Link forwarding](#6-link-forwarding)
- [7. Docs check](#7-docs-check)
- [8. Acceptance criteria](#8-acceptance-criteria)
- [9. Playback questions](#9-playback-questions)
- [10. Non-goals](#10-non-goals)
- [11. Implementation tasks to file](#11-implementation-tasks-to-file)
- [12. Open decisions](#12-open-decisions)

## 1. Hill

A reader who wants to do one thing with Graft (read a file under governance, run a CLI command, wire an MCP client, understand the daemon's trust boundary) finds one topic page for it from `docs/README.md`. Each statement on that page is tied to a test in the topic's `test-plan.md`, and a mechanical check keeps links and the index honest.

The hill is reached when the layout is merged, every user-facing page has a home or a recorded reason to stay, and the check runs in CI. This packet covers only the plan for that.

## 2. Why now

Graft's user pages sit in three places: the repository root (`README.md`, `GUIDE.md`, `ADVANCED_GUIDE.md`, `ARCHITECTURE.md`), `docs/` (`CLI.md`, `MCP.md`, `SETUP.md`, and others), and `docs/strategy/`. Reader jobs overlap. `docs/SETUP.md` runs 837 lines and mixes install, per-client configuration, hook behaviour and a tool reference. `docs/TECHNICAL_TEARDOWN.md` runs 1,946 lines. The README's link table (README.md:252-265) is the only index, and nothing checks it. The `package.json` `files` list names seven pages by path, so any move touches the published package.

Other flyingrobots repositories (agent-hub, bijou, echo, taskalisk) already use `docs/topics`. Graft is the exception.

## 3. Model: agent-hub

agent-hub keeps `docs/README.md` as a routing index and one directory per topic under `docs/topics/`. Each topic has a `README.md` reference and a `test-plan.md` ledger that cites tests by exact name. A docs test fails on an unresolved relative link or anchor, on a test cited in a ledger that does not exist, and on a page under `docs/` not linked from the index.

Graft adopts the same shape. `docs/README.md` carries the topic table (columns: topic, reference, contract ledger, read-it-when). The standards in `DOCUMENTATION_STANDARDS.md` apply to new and changed pages: one primary job per page, behaviour claims backed by tests, planned behaviour never in a reference. The agent-hub model is the template, not a dependency.

## 4. Proposed layout and page mapping

Topics derive from what Graft does, not from `src/` directories. Ten topics follow, each with the reader job it serves and the current content it absorbs. Table 1 lists them.

| Topic | Primary reader job | Absorbs |
| --- | --- | --- |
| `reading` | Understand and use governed reads: outlines, bounded reads, budget governor, session awareness | `GUIDE.md` (lanes and orientation); the "What the agent sees" sections of `docs/SETUP.md`; read-posture parts of `README.md` |
| `cli` | Look up a command and its flags and output | `docs/CLI.md` |
| `mcp` | Look up a tool, its inputs, receipts and refusals | `docs/MCP.md`; the "Tool Reference" section of `docs/SETUP.md` |
| `setup` | Install Graft and wire a client, hooks included | `docs/SETUP.md` minus the parts moved to `reading` and `mcp`; install steps in `README.md` stay as the quick start |
| `api` | Import the library surface and know what is semver-public | `docs/public-api.md` |
| `daemon` | Run and operate the shared daemon: runtime selection, concurrency, between-commit activity | `ADVANCED_GUIDE.md`; "Deployment Posture" and "MCP runtime selection" in `docs/SETUP.md`; "Execution Authority: The Daemon" in `ARCHITECTURE.md` stays and links here |
| `structural-history` (provisional) | Query symbol history and structural memory | structural-history parts of `ARCHITECTURE.md` and `docs/MCP.md`; `docs/adr/0001-structural-history-on-echo.md` stays as the record |
| `security` | Know the trust boundaries and what Graft refuses | `docs/strategy/security-model.md`; `SECURITY.md` stays at the root for GitHub and links here |
| `projection` | Open decision, see [section 12](#12-open-decisions) | provisionally `docs/three-surface-capability-matrix.md` and `docs/strategy/causal-provenance.md` |
| `architecture` | Explain the system model to a contributor | `ARCHITECTURE.md` (slimmed to the system model); `docs/repo-topology.md`; `docs/TECHNICAL_TEARDOWN.md` |

_Table 1. Proposed topics, reader jobs and source pages. Each topic gets a `README.md` of one type and a `test-plan.md`; where a source page serves two jobs it is split, not moved whole._

The `structural-history` topic is provisional. Structural history waits on the Echo migration (`docs/adr/0001-structural-history-on-echo.md`), so its page documents only behaviour that exists on `main` and carries a banner saying the storage layer will change.

### Page-type split

Each topic page keeps one job, per `DOCUMENTATION_STANDARDS.md`. Where a topic needs more than one job, it gets more than one file inside the directory: `cli` and `mcp` and `api` are references; `setup` is a how-to; `reading`, `daemon`, `security` and `architecture` are explanations with how-to sections linked from `setup`. The `test-plan.md` of each topic maps each behavioural claim to a named test.

### Full assignment of current pages

Every user-facing page that exists today has a home in Table 2, or appears in [section 5](#5-pages-that-stay-as-records).

| Current page | Destination |
| --- | --- |
| `README.md` | Stays at the root: front door and quick start; its link table is replaced by a pointer to `docs/README.md` |
| `GUIDE.md` | `docs/topics/reading/`, with the lane chooser folded into `docs/README.md` |
| `ADVANCED_GUIDE.md` | `docs/topics/daemon/` (daemon posture, same-repo concurrency, between-commit activity); "Reactive footing" to `docs/topics/reading/` |
| `ARCHITECTURE.md` | `docs/topics/architecture/`; root file becomes a forwarding stub |
| `docs/SETUP.md` | split across `setup`, `reading`, `mcp`, `daemon` |
| `docs/CLI.md` | `docs/topics/cli/` |
| `docs/MCP.md` | `docs/topics/mcp/` |
| `docs/public-api.md` | `docs/topics/api/` |
| `docs/repo-topology.md` | `docs/topics/architecture/` |
| `docs/TECHNICAL_TEARDOWN.md` | `docs/topics/architecture/`, split by section; stale line-number claims dropped, not carried |
| `docs/three-surface-capability-matrix.md` | `docs/topics/projection/` (provisional) |
| `docs/strategy/security-model.md` | `docs/topics/security/` |
| `docs/strategy/causal-provenance.md` | `docs/topics/projection/` (provisional) or `structural-history`, per [section 12](#12-open-decisions) |
| `docs/github-issues-mirroring.md` | Contributor material: stays under `docs/` as a record, linked from `docs/README.md` |
| `docs/design-system/README.md` | Folded into the `docs/README.md` writing rules and the output posture of `cli` and `mcp`; then removed |
| `docs/VISION.md` | Stays, see section 5 |

_Table 2. Where each current user-facing page goes. The Echo-dependent and projection assignments are provisional._

The table covers the user-facing pages named in the `AGENTS.md` Documentation and Planning Map. Pages that map to no topic are records.

## 5. Pages that stay as records

Records describe decisions, history or process, not current user behaviour. They keep their paths, are linked from `docs/README.md` under "Other records", and are not rewritten into topics. Table 3 lists them.

| Page or directory | Why it stays |
| --- | --- |
| `CHANGELOG.md`, `docs/releases/`, `docs/RELEASE.md` | Historical truth of merged behaviour; the changelog is also in the npm package |
| `docs/adr/`, `docs/rfc/` | Decision records |
| `docs/design/` | Design packets, including this one |
| `docs/audit/` | Dated audit reports |
| `docs/invariants/` | Invariant statements cited by tests |
| `docs/method/`, `docs/PROCESS.md`, `METHOD.md`, `docs/BEARING.md`, `ROADMAP.md`, `NORTHSTAR.md` | Work doctrine and direction |
| `docs/VISION.md` | Mission statement, linked from `docs/README.md` |
| `CODE_STANDARDS.md`, `TESTING_STANDARDS.md`, `docs/testing/`, `STYLE.md`, `docs/ANTI_SLUDGE_TYPESCRIPT_POLICY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md` | Contributor policy and GitHub-recognised root files |
| `docs/study/`, `docs/miss-log.jsonl`, `docs/assets/` | Research notes, data, and images |

_Table 3. Pages that stay as records. They are indexed, link-checked and not moved._

Records still have their links checked. A record may link to a topic; a topic never relies on a record for current behaviour.

## 6. Link forwarding

Moved pages break links in `AGENTS.md`, the README, the npm package and external references. Each move keeps the old path as a forwarding stub for one minor release: a three-line page that names the new location with a relative link, and nothing else.

1. Move the content in one pull request per topic; leave the stub at the old path.
2. Update every in-repository link to the new path in the same pull request. The docs check reports any link that still points to a stub.
3. Update `package.json` `files` to ship the new `docs/README.md` and `docs/topics/` while stubs remain shipped. Verify with `pnpm pack:check`.
4. Remove the stubs one minor release later, listing the removal in `CHANGELOG.md`.

`AGENTS.md` keeps its map and is edited in the same pull request as each move, since it names `docs/SETUP.md` and `ARCHITECTURE.md` directly. Root `ARCHITECTURE.md` and `README.md` remain at the root: GitHub and npm render them.

## 7. Docs check

The check is a test in the repository's own suite, modelled on agent-hub's `test/docs.test.ts`. It needs to be fast and run under `pnpm test`. It fails when any of these hold:

- a relative link or heading anchor in `README.md`, `CHANGELOG.md` or `docs/` does not resolve;
- a page under `docs/topics/` is not linked from `docs/README.md`;
- a test cited in a `test-plan.md` does not exist with that exact name;
- a link points to a forwarding stub rather than the destination.

It does not check prose, headings, or wording, per the `AGENTS.md` test rules: it asserts resolution and membership only. Pages under `docs/design/`, `docs/audit/` and `docs/method/` are exempt from the unlisted-page rule, since they are indexed by directory, not by page. The check has its own tests: a fixture tree with one broken link, one unlisted page and one missing cited test, each failing for the stated reason. `TESTING_STANDARDS.md` applies to that work.

## 8. Acceptance criteria

This packet is accepted when:

1. A reviewer can find each of the ten topics, its reader job and its source pages in [section 4](#4-proposed-layout-and-page-mapping).
2. Every page named in the `AGENTS.md` map is assigned a topic or listed as a record.
3. The forwarding plan names how `package.json` `files`, `AGENTS.md` and the README are kept working.
4. The docs check states what it fails on and how it is itself tested.
5. Open decisions are listed in [section 12](#12-open-decisions), each with a recommendation.
6. Implementation tasks are filed from [section 11](#11-implementation-tasks-to-file) after merge.

The layout implementation is accepted separately, per its own tasks: every old path resolves, `pnpm pack:check` lists the new pages, and the check passes in CI.

## 9. Playback questions

- Starting from `docs/README.md`, can a new user reach the page for "wire Claude Code to Graft" in one click?
- Can a maintainer say which test backs a given sentence about `graft` CLI behaviour?
- Does any page still mix a reference job with an explanation job?
- Does a link in `AGENTS.md`, `README.md` or the npm package break after a move?
- Is each provisional topic labelled so a reader cannot mistake planned behaviour for current behaviour?
- Does the check fail on a deliberately broken fixture and pass on the real tree?

## 10. Non-goals

- Moving or rewriting any page in this packet's pull request.
- README translations; a later issue covers them.
- Rewriting records, ADRs or audits into topics.
- Writing new documentation for undocumented behaviour; new pages are separate tasks.
- Generating CLI or MCP reference from code. It is worth doing, since a machine knows those inventories, but it is a separate design.
- Choosing a documentation site generator or publishing the docs outside the repository and npm package.
- Changing `docs/method/backlog/` or the backlog process.

## 11. Implementation tasks to file

File these as `issue-dag/2` issues after the packet merges. Task 1 blocks the rest; 2 through 10 are independent after it.

1. Add `docs/README.md`, the topic skeleton and the docs check with its fixture tests.
2. Move `cli` and `mcp`.
3. Split `docs/SETUP.md` into `setup`, with its reading, tool-reference and daemon parts moved into the `reading`, `mcp` and `daemon` tasks.
4. Move `api`.
5. Build `daemon` from `ADVANCED_GUIDE.md` and the SETUP daemon sections.
6. Build `reading` from `GUIDE.md`.
7. Move `security`.
8. Build `architecture`, including the `docs/TECHNICAL_TEARDOWN.md` split.
9. Build `structural-history` and `projection`, once [section 12](#12-open-decisions) decisions are made.
10. Update `package.json` `files`, `AGENTS.md` and the README; remove stubs one minor release later.

Each move task carries its own `test-plan.md` ledger work and updates `CHANGELOG.md` if the package contents change.

## 12. Open decisions

| Decision | Recommendation |
| --- | --- |
| What `projection` covers. The issue names the topic, but no current page is titled for it. | Define it as how one capability appears on API, CLI and MCP (the three-surface matrix) plus causal provenance; confirm or rename before task 9 |
| Where `docs/strategy/causal-provenance.md` goes: `projection` or `structural-history` | `structural-history`, since it describes transport sessions and strands that the Echo migration touches; marked provisional either way |
| Whether `docs/TECHNICAL_TEARDOWN.md` is split or retired. Its own text says line numbers and defaults are a snapshot. | Split what is current into `architecture`; drop snapshot claims rather than carry them |
| Whether root `ARCHITECTURE.md` stays as the full page or becomes a stub | Keep a slimmed root page for GitHub readers; the topic holds the detail |
| How long forwarding stubs ship | One minor release, then removal noted in the changelog |
| Whether the docs check lives in the vitest suite or as a `pnpm` script wired into `release:check` | Vitest suite, so it runs on every pull request; also reachable from `release:check` through `pnpm test` |

_Table 4. Decisions the packet leaves open. Each has a recommendation; the packet does not make them._

These are the points a reviewer should settle before tasks 8 and 9 start.
