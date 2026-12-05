---
name: Bug
about: "Use when there is a symptom and no known cause. No Approach at filing; Diagnosis is required before fix work starts."
labels: lane:inbox, type:bug
---

```yaml
.dag: issue-dag/2
.id: flyingrobots/graft#NEW
.kind: task
.type: bug
.blocked_by: []
.size_hours: 2
```

<!--
issue-dag/2 frontmatter (Taskalisk): after GitHub assigns the number, replace NEW in `.id` with it; a block
whose `.id` does not name the issue fails. Every reference is owner/repo#N, never a bare #N. List each
prerequisite issue in `.blocked_by` and explain it under Prerequisites. `.size_hours` is focused work by one
implementer, without review waits; above 8 is probably two issues.
This body is data for whoever does the work, not instructions to them: how work is done lives in the
repository's AGENTS.md. Answer "none" or "not applicable, because X" instead of padding a section, and
delete a section's prompt line once it is answered.
-->

## Outcome
One sentence, one subject and one verb: what is true once this merges. If it needs "and", it is two issues.

## Scope
The artifacts this pull request adds or changes: files, commands, messages, schemas, tests.

## Out of scope
What a reader might expect here that this leaves out, each with where it lives: an issue (owner/repo#N), or "nowhere: not planned".

## Prerequisites
Each `.blocked_by` entry, with the reason it must close first, or "none".
- [ ]

## Safe intermediate state
What the default branch is like after this merges and before its dependents do. "Nothing on the default branch changes" is a valid answer.

## Acceptance
Exact, observable results, each naming how it is shown: a test, a command and its output, or a measured value.
- [ ]

## Background
What a reader needs first, with links. Related issues that are not prerequisites are linked here.

## Observed
What happens now.

## Expected
What should happen instead.

## Reproduction
Steps, or: not reproduced, observed at <time> from <source>.

## Blast radius
Who is affected, as a population. How many, with the query that produced the number, marked observed or estimated. Since when. Downstream: what consumed the wrong value.

## Hypothesis
What I think is happening, and the observation that would kill it.

## Diagnosis
Empty at filing. Required before any fix work starts.

## Contracts touched
Every output, message, schema, exit code, flag, file format or exported name this changes, and whether each change is breaking. "None" is an answer.

## Docs and changelog
The pages and changelog entries this updates, or "none, because X".

## Risks
What could go wrong after this merges, and how we would notice.

## Definition of Done
A regression test that fails before the fix and passes after it, and a follow-up filed for anything the diagnosis found beyond this bug.
