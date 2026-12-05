---
name: Research
about: "Use when there is one answerable question and a decision waits on the answer."
labels: lane:inbox, type:spike
---

```yaml
.dag: issue-dag/2
.id: flyingrobots/graft#NEW
.kind: task
.type: research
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

## The question
One sentence, answerable.

## What decision waits on it
If nothing does, do not file this.

## What would settle it
The observation, the method, and where the data lives.

## Aperture
What this cannot see, so a negative result is not read as a positive.

## Possible answers and what each implies
Written before looking.

## Evidence
Empty at filing. The value, the command that produced it, the timestamp.

## Risks
What could go wrong after this merges, and how we would notice.

## Definition of Done
An answer under Evidence, or a declared unanswerable-because, and the decision it waited on told.
