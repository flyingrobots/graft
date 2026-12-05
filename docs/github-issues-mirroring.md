# GitHub Issues as Graft's work tracker

Graft keeps its pending work in GitHub Issues, each carrying `issue-dag/2` frontmatter that Taskalisk compiles into a dependency graph. Design and execution evidence stays in the repository: design packets in `docs/design/`, retros and witnesses under `docs/method/`. The METHOD backlog lanes and cards are retired (flyingrobots/graft#322); `docs/method/backlog/` is a frozen archive.

## Labels

Lanes and backlog cards are retired (flyingrobots/graft#322). Issues are the only tracker, and their order comes from `taskalisk plan`, not from labels. The `scope:*` and `p0`–`p3` labels remain optional triage hints; existing `lane:*` labels are historical.

These labels are the bootstrap set the label script creates:

```bash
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

- the Taskalisk issue(s) it closes (`Closes flyingrobots/graft#N`),
- design packet path (if required by METHOD),
- what changed in terms of quality gates and tests.

## Operator quick command

Run `pnpm gh:issues` on first setup or when labels drift.
Run `pnpm gh:issues:check` to check the issue templates and that every open issue carries `issue-dag/2` frontmatter.
