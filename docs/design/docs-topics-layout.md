---
title: "Design packet — docs/topics layout"
---

# Design packet: docs/topics layout

This packet proposes that Graft's user documentation move into `docs/topics/<topic>/` pages, each paired with a `test-plan.md` ledger, with a docs check that fails on broken links and unlisted pages. It is a plan only: no page moves or changes in this packet's pull request. Implementation tasks are filed from it. It closes [flyingrobots/graft#318](https://github.com/flyingrobots/graft/issues/318).

Status: draft for review; the six decisions in section 12 are made, written 2026-12-05 against `main` at `1a9b4dc5`. A human editorial pass and a target-reader review have not happened. The page assignments in [section 4](#4-proposed-layout-and-page-mapping) come from page titles, headings and the existing entry tables in `README.md` and `docs/design-system/README.md`. The source pages were not read line by line, so each move task re-confirms its assignment.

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
- [12. Decisions](#12-decisions)

## 1. Hill

A reader who wants to do one thing with Graft (read a file under governance, run a CLI command, wire an MCP client, understand the daemon's trust boundary) finds one topic page for it from `docs/README.md`. Each statement on that page is tied to a test in the topic's `test-plan.md`, and a mechanical check keeps links and the index honest.

The hill is reached when the layout is merged, every user-facing page has a home or a recorded reason to stay, and the check runs in CI. This packet covers only the plan for that.

## 2. Why now

Graft's user pages sit in three places: the repository root (`README.md`, `GUIDE.md`, `ADVANCED_GUIDE.md`, `ARCHITECTURE.md`), `docs/` (`CLI.md`, `MCP.md`, `SETUP.md`, and others), and `docs/strategy/`. Reader jobs overlap. `docs/SETUP.md` runs 837 lines and mixes install, per-client configuration, hook behaviour and a tool reference. `docs/TECHNICAL_TEARDOWN.md` runs 1,946 lines. The README's link table (README.md:250-265) is the only index, and nothing checks it. The `package.json` `files` list names nine pages by path, so any move touches the published package.

Other flyingrobots repositories (agent-hub, bijou, echo, taskalisk) already use `docs/topics`. Graft is the exception.

## 3. Model: agent-hub

agent-hub keeps `docs/README.md` as a routing index and one directory per topic under `docs/topics/`. Each topic has a `README.md` reference and a `test-plan.md` ledger that cites tests by exact name. A docs test fails on an unresolved relative link or anchor, on a test cited in a ledger that does not exist, and on a page under `docs/` not linked from the index.

Graft adopts the same shape. `docs/README.md` carries the topic table (columns: topic, reference, contract ledger, read-it-when). The documentation standards (`DOCUMENTATION_STANDARDS.md`, kept outside this repository in the maintainer's agent standards) apply to new and changed pages: one primary job per page, behaviour claims backed by tests, planned behaviour never in a reference. The agent-hub model is the template, not a dependency.

## 4. Proposed layout and page mapping

Topics derive from what Graft does, not from `src/` directories. Ten topics follow, each with the reader job it serves and the current content it absorbs. Table 4.1 lists them.

| Topic | Primary reader job | Absorbs |
| --- | --- | --- |
| `reading` | Understand and use governed reads: outlines, bounded reads, budget governor, session awareness | the "What the agent sees" sections of `docs/SETUP.md`; "Reactive footing" from `ADVANCED_GUIDE.md` |
| `cli` | Look up a command and its flags and output | `docs/CLI.md`; the "Standalone CLI Usage" lane of `GUIDE.md` |
| `mcp` | Look up a tool, its inputs, receipts and refusals | `docs/MCP.md`; the "Tool Reference" section of `docs/SETUP.md` |
| `setup` | Install Graft and wire a client, hooks included | `docs/SETUP.md` minus the parts moved to other topics; the "Initialize a Repository" lane of `GUIDE.md`; install steps in `README.md` stay as the quick start |
| `api` | Import the library surface and know what is semver-public | `docs/public-api.md` |
| `daemon` | Explanation: how the daemon works (runtime selection, concurrency, between-commit activity) | `ADVANCED_GUIDE.md`; the "Shared Daemon Mode" lane of `GUIDE.md`; "Deployment Posture" and "MCP runtime selection" in `docs/SETUP.md`; "Execution Authority: The Daemon" in `ARCHITECTURE.md`, which task 5 replaces with a pointer here |
| `structural-history` (provisional) | Query symbol history and structural memory | the WARP sections of `ARCHITECTURE.md` and the Structural History tool group (`graft_diff`, `graft_since`, `graft_map`) in `docs/MCP.md`; `docs/adr/0001-structural-history-on-echo.md` stays as the record |
| `security` | Know the trust boundaries and what Graft refuses | `docs/strategy/security-model.md`; `SECURITY.md` stays at the root for GitHub and links here |
| `projection` | How one capability appears on API, CLI and MCP (decided, [section 12](#12-decisions)) | `docs/three-surface-capability-matrix.md` |
| `architecture` | Explain the system model to a contributor | `ARCHITECTURE.md` (slimmed to the system model, root page stays); `docs/repo-topology.md`; `docs/TECHNICAL_TEARDOWN.md`; `docs/strategy/causal-provenance.md` (transport sessions, causal workspaces, strands); the "Big Picture" tiers of `GUIDE.md` |

_Table 4.1. Topics, reader jobs and source pages, agreeing with Tables 4.2 and 12.1. Each topic gets a `README.md` of one type and a `test-plan.md`; where a source page serves two jobs it is split, not moved whole._

The `structural-history` topic is provisional. Structural history waits on the Echo migration (`docs/adr/0001-structural-history-on-echo.md`), so its page documents only behaviour that exists on `main` and carries a banner saying the storage layer will change.

### Page-type split

Each topic page keeps one job, per `DOCUMENTATION_STANDARDS.md`. Where a topic needs more than one job, it gets more than one file inside the directory: `cli`, `mcp`, `api` and `projection` are references; `reading`, `daemon`, `security`, `architecture` and `structural-history` are explanations; `setup` is how-to pages. The how-to parts (install, wire a client, start the daemon) are separate pages inside `setup`, not mixed into the explanation pages, and the explanation pages link to them. `setup/` is a shared folder: each topic task adds only its own page there (task 5 adds "start the daemon", task 9 adds install and client pages), so the tasks stay independent. The `test-plan.md` of each topic maps each behavioural claim to a named test.

### Full assignment of current pages

Every user-facing page that exists today has a home in Table 4.2, or appears in [section 5](#5-pages-that-stay-as-records).

| Current page | Destination |
| --- | --- |
| `README.md` | Stays at the root: front door and quick start; its link table is replaced by a pointer to `docs/README.md` |
| `GUIDE.md` | Split, because it is mostly lanes: "Initialize a Repository" to `setup`, "Standalone CLI Usage" to `cli`, "Shared Daemon Mode" to `daemon`, "Big Picture" to `architecture`; the orientation checklist and rule of thumb fold into `docs/README.md`; then task 12 replaces the root file with a forwarding stub, which task 13 removes |
| `ADVANCED_GUIDE.md` | `docs/topics/daemon/` (daemon posture, same-repo concurrency, between-commit activity); "Reactive footing" to `docs/topics/reading/`; the root file then leaves a stub |
| `ARCHITECTURE.md` | `docs/topics/architecture/` holds the detail; the root file stays as a slimmed page for GitHub and npm readers, not a stub |
| `docs/SETUP.md` | split across `setup`, `reading`, `mcp`, `daemon` |
| `docs/CLI.md` | `docs/topics/cli/` |
| `docs/MCP.md` | `docs/topics/mcp/` |
| `docs/public-api.md` | `docs/topics/api/` |
| `docs/repo-topology.md` | `docs/topics/architecture/` |
| `docs/TECHNICAL_TEARDOWN.md` | `docs/topics/architecture/`, split by section; stale line-number claims dropped, not carried |
| `docs/three-surface-capability-matrix.md` | `docs/topics/projection/` |
| `docs/strategy/security-model.md` | `docs/topics/security/` |
| `docs/strategy/causal-provenance.md` | `docs/topics/architecture/`, per [section 12](#12-decisions) |
| `docs/github-issues-mirroring.md` | Contributor material: stays under `docs/` as a record, linked from `docs/README.md` |
| `docs/design-system/README.md` | Moved to its own page, `docs/WRITING.md`, linked from `docs/README.md`, by task 1 (output posture also informs `cli` and `mcp`); then removed |
| `docs/VISION.md` | Stays, see section 5 |

_Table 4.2. Where each current user-facing page goes. Only `structural-history` is provisional, pending the Echo migration._

The table covers the user-facing pages named in the `AGENTS.md` Documentation and Planning Map. Pages that map to no topic are records.

## 5. Pages that stay as records

Records describe decisions, history or process, not current user behaviour. They keep their paths, are linked from `docs/README.md` under "Other records", and are not rewritten into topics. Table 5.1 lists them.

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

_Table 5.1. Pages that stay as records. They are indexed, link-checked and not moved._

Records still have their links checked, and link-only edits to a record (repointing a link to a moved page) are allowed in the task that moves the page; no other edit to a record is in scope. A record may link to a topic; a topic never relies on a record for current behaviour.

## 6. Link forwarding

Moved pages break links in `AGENTS.md`, the README, the npm package and external references. Each move keeps the old path as a forwarding stub for one minor release: a three-line page that names the new location with a relative link, and nothing else.

1. Move the content in one pull request per topic; leave the stub at the old path.
2. Update every in-repository link to the new path in the same pull request. The docs check reports any link that still points to a stub.
3. Update the topic's `package.json` `files` entries in the same pull request, so the new pages ship while stubs remain shipped. Verify with `pnpm pack:check`.
4. Remove the stubs one minor release later, as its own task blocked on that release, listing the removal in `CHANGELOG.md`.

`AGENTS.md` keeps its map and is edited in the same pull request as each move, since it names `docs/SETUP.md` and `ARCHITECTURE.md` directly. Root `ARCHITECTURE.md` (slimmed) and `README.md` remain at the root: GitHub and npm render them. `AGENTS.md`, `CLAUDE.md` and the `.github` issue and pull request templates are out of scope for the layout: they are agent and GitHub configuration, not user documentation, and only their links to moved pages are updated.

## 7. Docs check

The check is a test in the repository's own suite, modelled on agent-hub's `test/docs.test.ts`. It needs to be fast and run under `pnpm test`. It fails when any of these hold:

- a relative link or heading anchor in any tracked `*.md` file, record directories included, does not resolve;
- a tracked `*.md` file outside the exemptions below is not linked from `docs/README.md` or from a topic it belongs to;
- a test cited in a `test-plan.md` does not exist with that exact name;
- a link points to a forwarding stub rather than the destination.

It does not check prose, headings, or wording, per the `AGENTS.md` test rules: it asserts resolution and membership only. Link resolution covers every tracked `*.md` file with no exemption, so records are link-checked. The unlisted-page rule exempts the record directories `docs/design/`, `docs/audit/`, `docs/method/`, `docs/releases/`, `docs/adr/`, `docs/rfc/`, `docs/invariants/`, `docs/study/` and `docs/testing/`, which are indexed by directory, not by page, and `docs/README.md` links each directory. It also exempts `AGENTS.md`, `CLAUDE.md` and the `.github` templates, which are agent and GitHub configuration. Every other file, root pages included, must be listed. The check has its own tests: a fixture tree with one broken link, one unlisted page and one missing cited test, each failing for the stated reason. `TESTING_STANDARDS.md` applies to that work.

## 8. Acceptance criteria

This packet is accepted when:

1. A reviewer can find each of the ten topics, its reader job and its source pages in [section 4](#4-proposed-layout-and-page-mapping).
2. Every page named in the `AGENTS.md` map is assigned a topic or listed as a record.
3. The forwarding plan names how `package.json` `files`, `AGENTS.md` and the README are kept working.
4. The docs check states what it fails on and how it is itself tested.
5. The coordinator decisions are recorded in [section 12](#12-decisions).
6. Each implementation task in [section 11](#11-implementation-tasks-to-file) is one independently mergeable outcome, and the tasks are filed after merge.

The layout implementation is accepted separately, per its own tasks: every old path resolves, `pnpm pack:check` lists the new pages, and the check passes in CI.

## 9. Playback questions

These questions test whether the layout works for a reader and a maintainer, and each is answered by walking the merged tree, not by reading this packet.

- Starting from `docs/README.md`, can a new user reach the page for "wire Claude Code to Graft" in one click?
- Can a maintainer say which test backs a given sentence about `graft` CLI behaviour?
- Does any page still mix a reference job with an explanation job?
- Does a link in `AGENTS.md`, `README.md` or the npm package break after a move?
- Is each provisional topic labelled so a reader cannot mistake planned behaviour for current behaviour?
- Does the check fail on a deliberately broken fixture and pass on the real tree?

If all six answers are yes after the last move task merges, the hill is reached.

## 10. Non-goals

This work stops short of the following, so reviewers do not expect it from the layout tasks.

- Moving or rewriting any page in this packet's pull request.
- README translations; a later issue covers them.
- Rewriting records, ADRs or audits into topics.
- Writing new documentation for undocumented behaviour; new pages are separate tasks.
- Generating CLI or MCP reference from code. It is worth doing, since a machine knows those inventories, but it is a separate design.
- Choosing a documentation site generator or publishing the docs outside the repository and npm package.
- Changing `docs/method/backlog/` or the backlog process.
- Restructuring `AGENTS.md`, `CLAUDE.md` or the `.github` templates beyond updating links.

Anything on this list needs its own packet.

## 11. Implementation tasks to file

File these as `issue-dag/2` issues after the packet merges. Each task is one independently mergeable outcome: it owns its slice of any split page, the links to it, its `package.json` `files` entries and its `AGENTS.md` link edits, and it leaves `main` green. Task 1 blocks the topic tasks; the topic tasks are independent of each other; the last two have their own blockers.

| # | Task | Blocked by |
| --- | --- | --- |
| 1 | Add `docs/README.md`, the topic skeleton and the docs check with its fixture tests; move the `docs/design-system/README.md` writing rules to their own page, `docs/WRITING.md`, linked from `docs/README.md`, and remove the old file | none |
| 2 | Build `cli`, including the `GUIDE.md` CLI lane | 1 |
| 3 | Build `mcp`, including the SETUP tool reference; the Structural History tool group of `docs/MCP.md` is left to task 10 | 1 |
| 4 | Build `api` | 1 |
| 5 | Build `daemon`, including the `GUIDE.md` daemon lane, the `ADVANCED_GUIDE.md` daemon posture, same-repo concurrency and between-commit sections, the SETUP daemon sections, the `ARCHITECTURE.md` "Execution Authority: The Daemon" section (replaced in the root file by a pointer), and the `setup/` "start the daemon" how-to page | 1 |
| 6 | Build `reading`, including the SETUP "What the agent sees" sections and the `ADVANCED_GUIDE.md` "Reactive footing" section | 1 |
| 7 | Build `security` | 1 |
| 8 | Build `architecture`, including the `TECHNICAL_TEARDOWN.md` split, `causal-provenance.md`, the `GUIDE.md` "Big Picture" tiers (moved out of `GUIDE.md` before task 12 retires it) and a slimmed root `ARCHITECTURE.md` | 1 |
| 9 | Build `setup`, including the `GUIDE.md` init lane and the SETUP install and client sections, as its own pages in `setup/` | 1 |
| 10 | Build `structural-history` (provisional), including the WARP sections of `ARCHITECTURE.md` (replaced in the root file by a pointer) and the Structural History tool group of `docs/MCP.md` (replaced by a pointer) | 1 |
| 11 | Build `projection` | 1 |
| 12 | Make `docs/SETUP.md` an index that points to its topics, replace `ADVANCED_GUIDE.md` with its forwarding stub, retire `GUIDE.md` into `docs/README.md`, and remove the `README.md` link table and add a pointer to `docs/README.md` | 2 to 11 |
| 13 | Remove the forwarding stubs and note the removal in `CHANGELOG.md` | 12 and a release that ships the stubs |

_Table 11.1. Implementation tasks and blockers. Each topic task carries its own `test-plan.md` ledger and a `CHANGELOG.md` entry if the package contents change._

Topic tasks move their sections and leave a short pointer in the old page where a section moved; they never remove a page, a leftover shell or the `README.md` table. Each topic task updates only the link in its own row of the root `README.md` link table, and adds its own row to the `docs/README.md` topic table. Task 12 alone reduces `SETUP.md` to an index, replaces `ADVANCED_GUIDE.md` with a stub, removes the root `README.md` link table and the `README.md` link table, and adds the pointer, so no topic task depends on another. Task 8 moves the "Big Picture" tiers out of `GUIDE.md` before task 12 retires it, and task 12 waits for all topic tasks. Root `ARCHITECTURE.md` stays and is slimmed by task 8; tasks 5 and 10 replace only their own sections with pointers, so the three tasks touch different sections and merge in any order.

## 12. Decisions

The coordinator decided all six questions on #354 and took each recommendation, except one. The packet recommended `structural-history` for `causal-provenance.md`; the Baker Street review ruling overrode that recommendation and placed it in `architecture`, because it defines concepts, not history or projection.

| Decision | Outcome |
| --- | --- |
| What `projection` covers | How one capability appears on API, CLI and MCP (the three-surface matrix); no current page is titled for it |
| Where `docs/strategy/causal-provenance.md` goes (recommendation overridden by the review ruling) | `architecture`: it defines transport sessions, causal workspaces and strands, which are concepts |
| Whether `docs/TECHNICAL_TEARDOWN.md` is split or retired | Split what is current into `architecture`; drop snapshot claims rather than carry them |
| Whether root `ARCHITECTURE.md` stays or becomes a stub | Keep a slimmed root page for GitHub readers; the topic holds the detail |
| How long forwarding stubs ship | One minor release, then removal noted in the changelog |
| Where the docs check lives | The vitest suite, so it runs on every pull request; it asserts links, anchors and topic membership, not prose |

_Table 12.1. Decisions made by the coordinator. All but the `causal-provenance.md` placement match the packet's earlier recommendations._

Tasks 8, 10 and 11 are blocked only by task 1, and can start from these outcomes once it merges.
