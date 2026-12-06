---
title: "G6.5 transactional activation"
legend: SURFACE
cycle: SURFACE_g6-5-transactional-activation
---

# G6.5 transactional activation

Issue: flyingrobots/graft#150. Contract: "Crash-consistent mutation semantics"
in [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).
Builds on G6.1 bindings, G6.2 store claims, G6.4 provider stores, the G5.5
consent authority and the G5.4 mutation journal.

## Hill

One call atomically initializes the provider store, creates the consent
authority, registers maintenance and creates the binding. Retries and
concurrent callers produce one of each, and a restart mid-activation leaves
either a complete binding or nothing that a binding points to.

Goalpost exit gate (remains true): a docs-only managed binding can be
activated, updated, paused, queried while frozen, and automatically paused when
its authority expires.

## Decisions

- Module `src/mcp/activation.ts`, `createActivationService(options)` with
  `activate`, `reconcile` and `status`. It composes the existing services; it
  owns no new storage except the maintenance registration.
- Activation runs inside `MutationJournal.execute`. The fence resource is the
  binding record (`history-binding/<hb>`), read as its record generation (0
  when absent); creating the binding at generation 0 is the compare-and-set.
- Step order inside `apply`: initialize provider store, grant consent
  authority, register maintenance, create binding. The binding is the commit
  point, so a binding never exists without an initialized store, a granted
  authority and a maintenance registration. Earlier steps are idempotent and
  are healed by a retry; before the binding they are inert.
- Maintenance registration is a new record
  `workspaces/<ws>/maintenance/<hb>.json` (strict: `schemaVersion`,
  `workspaceId`, `historyBindingId`, `mode` `session-bound | durable-grant`,
  `registeredAt`; unknown fields quarantine). It is created fail-closed over
  quarantine. A registration is only effective while the binding is `active`
  and readable; pause, expiry and revocation make it inert without deleting it.
  The runner is G6.6/G6.7.
- `reconcile` runs the journal's startup reconcile with a probe: a prepared
  record whose binding exists (and matches the plan's binding) is `applied`;
  a missing binding is `not-applied`; an unreadable or quarantined binding is
  `indeterminate`.
- Replay of a committed key returns the stored result without re-applying.
  A different binding already present on the store or ID is refused by the
  G6.1/G6.2 checks and the activation aborts.
- Reads of binding, authority, maintenance and journal records fail closed on
  quarantine: a quarantined record is never treated as absent.

## Acceptance criteria

1. Activation yields an initialized store, granted authority, maintenance
   registration and active binding, readable after a restart.
2. Same key retried: one result, one of each; concurrent callers with one key
   and with different keys on one binding: exactly one binding wins.
3. A failure at each step (store, authority, maintenance, binding) leaves no
   binding; retry completes.
4. Restart over a prepared record reconciles to committed or aborted; an
   indeterminate state is quarantined.
5. Quarantined binding or maintenance record fails closed.
6. Exit gate: update, pause, frozen query, expiry auto-pause over an
   activated docs-only binding.

## Non-goals

Maintenance runner and fencing (G6.6, G6.7), purge, public tools, repo-local
stores.
