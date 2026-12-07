---
title: "G8.1 exclusion matching and precedence"
legend: SURFACE
cycle: SURFACE_g8-1-exclusion-matching-precedence
---

# G8.1 exclusion matching and precedence

Issue: flyingrobots/graft#163. Contract: "Exclusion, preservation, and
deletion" and "Exclusion precedence" in `SURFACE_graft-managed-workspace-store.md`;
roadmap row G8.1. Builds on the G1.6 exclusion registry
(`src/mcp/record-repositories.ts`), the G4.3 policy cache and the G6.6
session-bound maintenance.

## Hill

A workspace location in the exclusion registry blocks durable serving and
background maintenance for itself and every descendant scope, view and history
binding, while preserving all state and leaving control-plane and deletion
paths open. A guard that cannot tell fails closed.

## Decisions

- Module `src/mcp/exclusion-policy.ts`: `createExclusionPolicy(repos)` with
  `status(target)` and `decide(target, operation)`.
- Matching: the registry holds workspace IDs (the canonical location). A target
  is `{workspaceId}` plus optional `viewId` / `historyBindingId` descendants.
  Descendants inherit the workspace decision, so a view, binding or scope inside
  an excluded workspace is excluded, and no descendant ID can opt out. Decisions
  never carry the parent workspace for a descendant target.
- Precedence table (`EXCLUSION_OPERATIONS`), exactly the contract table plus
  durable write: `ephemeral-read`, `status`, `plan`, `explicit-deletion` are
  allowed while excluded; `cache-read`, `historical-query`, `durable-write`,
  `background-maintenance`, `automatic-prune` are blocked with
  `WORKSPACE_EXCLUDED`. An unknown operation is blocked.
- Allowed operations never consult the registry, so a corrupt registry cannot
  weaken or strengthen them. Blocked-class operations read the registry with
  fail-closed quarantine: an unreadable registry blocks with
  `EXCLUSION_UNREADABLE`. Decisions are fresh `{allowed, code?}` projections.
- Registry content is validated on read: IDs must be typed workspace IDs; the
  caller's target is copied once into plain fields.
- Cache wiring: `createPolicyCache` takes an optional `exclusions` policy.
  Excluded: `get` is a miss and `put` is refused (`workspace-excluded`); an
  unreadable registry returns the quarantined result. Nothing is deleted.
- Maintenance fence: `openSession` and `update` refuse with
  `WORKSPACE_EXCLUDED` (or `EXCLUSION_UNREADABLE`). `update` re-checks after the
  authorizing write, because an exclude can land during any await; `close`
  stays allowed so a held session can be released.
- Preservation: exclusion changes no record other than the registry.

## Non-goals

Include/exclude plans and commits (G8.2), forget (G8.3), purge (G8.4), prune
tooling (G8.5), nested-workspace root discovery, deny policy. No new production
`node:path` import.

## Acceptance

Excluded workspace blocks the five blocked operations and allows the four
allowed ones; descendant targets inherit; other workspaces unaffected; include
restores serving without resuming bindings; a quarantined registry blocks and
allowed operations still pass; cache get/put blocked while data stays on disk;
maintenance open/update refused, close allowed; an exclude landing between the
authorizing write and the history update refuses the update and writes no
history; restart (fresh instances) reproduces the decision.
