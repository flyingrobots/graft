---
title: "G5.7 specialized-command enforcement"
legend: SURFACE
cycle: SURFACE_g5-7-specialized-command-enforcement
---

# G5.7 specialized-command enforcement

Issue: flyingrobots/graft#145. Contract: "Mutating commands consume plans" and
the specialized-command acceptance criterion in
`SURFACE_graft-managed-workspace-store.md`. Builds on G5.1 plan, G5.2 approval,
G5.3 preconditions, G5.4 journal, G5.5 consent and G5.6 prune.

## Hill

Every specialized mutation command (`track`, `purge-history`, `forget`,
`relink`, `prune`, `include`, `exclude`) is a thin alias over one commit engine.
A call without a stored plan and an approval token is refused before anything
mutates. No alias owns a mutation path of its own.

## Decisions

- Module `src/mcp/operation-commit.ts`: `createOperationCommitEngine` with
  `submitPlan`, `commit` and `commitSpecialized`. `commitSpecialized` maps a
  tool name to an operation kind through a fixed alias table and calls the same
  internal `commit`. It adds one check: the stored plan's operation equals the
  alias's operation.
- Request shape `{ planId, approvalToken }`, exactly those own string keys.
  Missing, extra, inherited or non-string fields refuse with
  `PLANLESS_MUTATION` (missing plan or token) or `MALFORMED_REQUEST`.
  The request is copied once into plain data and only the copy is used.
- Plan registry: `plans/<planId>.json` in the record store. `submitPlan` deep
  copies the caller's plan as plain data, rebuilds it with
  `buildOperationPlan`, requires the claimed `planId` and `planDigest` to match
  the rebuild, and writes with expected generation 0. Resubmitting the same plan
  is a no-op; a stored record whose key or digest disagrees with its content is
  `PLAN_UNREADABLE`, as is a quarantined one (fail closed).
- Commit order: load plan; read the plan's claim `commit-claims/<planId>.json`.
  No claim: validate and consume the approval token (G5.2), then create the claim
  with expected generation 0 (a conflict means a rival claimed first and this
  call proceeds as a claimed retry). A claim exists: the plan is already
  approved, the token is not consumed again, and the call proceeds. Then run the
  registered executor for the plan's operation with the idempotency key
  `op/<planId>`, derived from the plan so a caller cannot pick a second key for
  one plan.
- Executors are injected per operation kind. An operation with no executor
  refuses `NO_EXECUTOR` before any approval is consumed or claim is written;
  there is no fallback mutation path. The G5.6 pruner is wrapped as the `prune`
  executor.
- Retry replays the journal result; a concurrent second commit sees the
  journal's in-progress refusal. Because the key is plan-derived, one plan can
  produce one effect.
- Restart: `reconcile` delegates to each executor's reconcile; a claimed plan
  whose commit never ran can be retried without a new token.
- Consent (G5.5) and the target-set recheck (G5.3) stay inside executors; the
  engine never widens a plan's target set because it never supplies targets.

## Non-goals

Executors for track, purge-history, forget, relink, include and exclude (their
G6 to G9 consumers), MCP tool registration and CLI wiring. No new production
`node:path` import.

## Acceptance

Planless, tokenless, unknown-field, inherited-field and non-string requests
refuse and call no executor. An alias given a plan of another operation
refuses. An alias and the generic commit run the same executor with the same
context. An operation with no executor refuses without consuming the token.
Retry replays without a second effect or a second approval. Two concurrent
commits run the executor once. A restart after approval and before execution
completes with no new token. A plan record whose ID differs from its key, or a
quarantined plan or claim, fails closed.
