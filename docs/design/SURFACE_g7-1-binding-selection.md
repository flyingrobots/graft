---
title: "G7.1 history binding selection"
legend: SURFACE
cycle: SURFACE_g7-1-binding-selection
---

# G7.1 history binding selection

Issue: flyingrobots/graft#155. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("History binding selection"). Builds on the G6.1 binding model
([SURFACE_g6-1-history-binding-model.md](SURFACE_g6-1-history-binding-model.md))
and the G2.4 conservative scope algebra.

## Hill

A historical query picks exactly one binding or refuses: an explicit binding
wins, otherwise an exact scope wins, otherwise a uniquely superior binding wins,
and anything else is `HISTORY_BINDING_AMBIGUOUS`. Candidates are never merged.

## Decisions

- New module `src/mcp/history-binding-selection.ts`. The record repositories
  gain `historyBindingIds(workspaceId)` (a directory listing), so selection can
  enumerate a workspace's bindings.
- Request: `{ workspaceId, historyBindingId?, trackingScopeId?, scope? }`.
  Unknown fields are refused. Without an explicit ID, a `scope` is required.
- Rule 1 (explicit): the named binding, read through `query` (so authority
  expiry is enforced). Unknown or unauthorized IDs return `none`; an
  unauthorized binding is indistinguishable from an absent one.
- Rule 2 (exact): bindings whose `trackingScopeId` equals the request, or whose
  scope is provably `equivalent` to the requested scope. One match wins; more
  than one distinct binding is ambiguous.
- Rule 3 (superior): among readable bindings whose scope provably `contains` or
  is `equivalent` to the request, the one contained by every other candidate
  wins. Ties, incomparable candidates and `unknown` relations are ambiguous.
  `unknown` never authorizes, so a binding with an unprovable relation is not
  a candidate at all.
- Rules pick among all bindings of the workspace. A paused binding is selected
  and marked `stale: true` (frozen watermark). When the winner is `unavailable`
  or `corrupt`, the result is `HISTORY_UNAVAILABLE`; selection never falls back
  to a broader binding. A quarantined binding record fails closed the same way
  for rules 2 and 3, since it could have changed the answer. A winner the
  session may not see returns `none`.
- G6.1 rejected a `""` scope root, so no repository-wide binding could exist;
  it now accepts `""` (the workspace root).
- Ambiguity lists only candidate IDs (`historyBindingId`, `trackingScopeId`)
  the session may know about (an injected `canSee` predicate); it never lists
  scopes, paths, or counts of hidden candidates.
- No matching binding returns `none` (tracking posture off).

## Acceptance criteria

1. Explicit beats an exact and a superior candidate; expiry is enforced.
2. Exact beats superior; two exact bindings are ambiguous.
3. A unique minimal superior binding is chosen; two incomparable or
   equal-scope superiors are ambiguous; ambiguity output omits hidden bindings.
4. A docs-only binding never selects for a repository-wide request.
5. A paused binding is selected and stale; unavailable and corrupt are not.
6. Results survive restart and are stable under concurrent selection and
   pause/update.

## Non-goals

Completeness reporting (G7.2), temporal coverage (G7.3), insufficient-history
errors (G7.5), tool adapters (G7.8).
