# GitHub Issues visibility and METHOD backlog mirroring

Graft keeps **execution truth** in `docs/method/backlog/` and `docs/design/`.
GitHub Issues is the public entry layer for visibility, conversation, and
triage.

## Is this already done by METHOD MCP?

Not in this repo yet.

We currently have a `METHOD` process and MCP-compatible workflow data sources
for METHOD lane views, but there is **no native in-repo daemon/bridge that
auto-syncs GitHub Issues to `docs/method/backlog` and `docs/design`** yet.

For now, synchronization is manual and deliberate:

- issue opened or updated by humans
- maintainer mirrors intent to markdown cards/designs before implementation
- implementation work and retros continue in repo-native files

## Why this split exists

- Issues lowers the barrier for external contributors.
- Backlog cards preserve high-fidelity process (`asap`, design packet,
  red/green, retro, and release gates).
- The mapping keeps one source of truth without hiding the project from
  non-Method participants.

## Label and lane mapping

- `lane:asap` -> `docs/method/backlog/asap/`
- `lane:up-next` -> `docs/method/backlog/up-next/`
- `lane:bad-code` -> `docs/method/backlog/bad-code/`
- `lane:cool-idea` -> `docs/method/backlog/cool-ideas/`
- `p0`/`p1`/`p2`/`p3` -> severity in `docs/method/backlog/*` frontmatter

These labels are the initial bootstrap set to create:

```bash
gh label create "lane:asap" --description "Track in docs/method/backlog/asap"
gh label create "lane:up-next" --description "Track in docs/method/backlog/up-next"
gh label create "lane:bad-code" --description "Track explicit technical debt in docs/method/backlog/bad-code"
gh label create "lane:cool-idea" --description "Track non-blocking idea in docs/method/backlog/cool-ideas"
gh label create "scope:core" --description "Core system scope"
gh label create "scope:warp" --description "WARP ontology/path/causal scope"
gh label create "scope:surface" --description "MCP/CLI/daemon surface scope"
gh label create "scope:daemon" --description "Daemon runtime scope"
gh label create "p0" --color D73A4A --description "Critical risk"
gh label create "p1" --color D93F0B --description "High severity"
gh label create "p2" --color FBCA04 --description "Medium severity"
gh label create "p3" --color 0E8A16 --description "Low priority"
```

Run this through the repo command:

```bash
pnpm gh:issues
# or npm run gh:issues
```

You can also run:

```bash
pnpm gh:issues:check
# or npm run gh-issues:check
```

That command is intentionally conservative:

- It is idempotent for existing labels (updates description/color when present).
- It does not touch backlog cards or Issues content.
- It only initializes shared label vocabulary plus the shared mapping policy pointer.

## Issue intake flow

1. A contributor opens an Issue from one of the Taskalisk templates, and sets `.id` in its frontmatter to the number GitHub assigned.
2. The maintainer records the issue's prerequisites as `.blocked_by` edges with `taskalisk edit --add-edge`; the issue body is the task plan.
3. Work is picked from the frontier that `taskalisk plan` computes, and a design packet is opened in `docs/design/` before implementation starts, per `METHOD.md`.
4. The pull request that does the work closes the issue (`Closes flyingrobots/graft#N`).

## Required fields

- Every open Issue carries `issue-dag/2` frontmatter; `taskalisk doctor` reports any that does not.
- Every task Issue fills the template's Outcome, Scope, Out of scope, Prerequisites, Safe intermediate state and Acceptance sections.
- Decision (graft#322): METHOD lanes and backlog cards are retired. Issues are the only tracker and `lane:*` labels are not required. `docs/method/backlog/` is a frozen archive.

## Suggested issue template usage

The templates are the canonical Taskalisk templates. Each starts with
`issue-dag/2` frontmatter, so the issue joins `taskalisk plan` once its `.id`
is set:

- `feature.md` -> features and parity gaps, and non-blocking ideas
- `bug.md` -> a regression or wrong behaviour whose cause is not yet known
- `task.md` -> other single-outcome work, including known technical debt
- `decision.md` -> a choice someone must make
- `research.md` -> one answerable question a decision waits on
- `investigation.md` -> something not yet understood
- `spike.md` -> a throwaway test of an approach

An Issue opened without a template is unmodeled until it is given
`issue-dag/2` frontmatter from the matching template.

## PR triage cross-check

When opening a PR, include:

- source Issue URL (if any),
- created/updated backlog path(s),
- design packet path (if required by METHOD),
- what changed in terms of quality gates and tests.

## Operator quick command

Run `pnpm gh:issues` on first setup or when labels drift.
Run `pnpm gh:issues:check` to validate template/label and issue-backlog sync posture.
