---
title: "G6.2 per-binding store abstraction"
legend: SURFACE
cycle: SURFACE_g6-2-per-binding-store
---

# G6.2 per-binding store abstraction

Issue: flyingrobots/graft#147. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Binding model": one logical history binding = one physical history store).
Builds on [G6.1](SURFACE_g6-1-history-binding-model.md).

## Hill

Graft enforces, durably and under concurrency, that one logical history
binding owns exactly one physical provider store, and that one physical store
is owned by at most one binding.

## Decisions

- A store claim is a new record `history-stores/<historyStoreId>.json`
  (`historyStoreClaims` repository), keyed by the store ID alone, so the claim
  is global across workspaces. Fields: `historyStoreId`, `historyBindingId`,
  `workspaceId`, `state` (`claimed | released`).
- `activate` claims the store (create, compare-and-set at generation 0, so
  concurrent claimers cannot both win) and then creates the binding. A store
  claimed by a different binding is refused with `HistoryStoreBoundError`.
- The same binding re-claiming its own store is idempotent, which heals a
  crash between claim and binding creation. A binding that already exists
  (with any store) is refused before any claim is written.
- If binding creation fails after a successful claim, the claim is released
  (`state: released`, update at its generation) so the store is not stranded.
  A released claim can be claimed again by compare-and-set.
- A store ID is immutable on a binding: `update` never changes it.
- `storeOwner(historyStoreId)` reports the owning binding or `none`; a claim
  that does not match its key reads back as quarantined, and activation
  against a quarantined claim fails closed.
- No physical deletion exists in the repositories; sharing one store among
  differently scoped bindings stays out of v1.

## Acceptance criteria

1. A second binding (same or other workspace) cannot activate on a claimed
   store; the refusal writes no binding.
2. Racing activations of one store: exactly one wins; the loser leaves no
   binding.
3. Racing activations of one binding ID with different stores: exactly one
   wins and the loser's store is released and claimable.
4. Claims and bindings survive a restart; a claim without a binding (crash)
   is healed by the same binding's retry and blocks other bindings.
5. A corrupt claim fails closed.

## Non-goals

Store initialization (G6.4), transactional activation (G6.5), purge/release
on binding removal, shared multi-scope stores.
