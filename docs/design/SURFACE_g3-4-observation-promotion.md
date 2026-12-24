---
title: "G3.4 deterministic observation promotion"
legend: SURFACE
cycle: SURFACE_g3-4-observation-promotion
---

# G3.4 deterministic observation promotion

Issue: flyingrobots/graft#124. Builds on G3.3 (#123), G1.4 (#106), G1.5
(incarnation records), G1.6 (exclusion registry). Contract:
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Deterministic observation promotion").

## Hill

After the first successful operation under an authorized workspace-root grant,
the daemon registers the Git or explicitly opened non-Git workspace under Graft
home, deterministically. An ad hoc file operation, a failed operation, an
excluded workspace and a `no-store` workspace register nothing. The target
repository never receives `.graft`.

## Decisions

- Module `src/daemon/observation-promotion.ts`, exporting a pure
  `decidePromotion` and `observeAfterSuccess(deps, request, run)`. `run` is the
  operation; promotion runs only when its outcome has `ok === true`. A failed
  operation promotes nothing. The operation's outcome is returned unchanged
  beside a `promotion` outcome, and a promotion failure never fails the read.
- Table (from the contract): resolution `authorized-discovered-git-workspace`
  is a Git workspace; `scoped-directory-workspace` is an opened non-Git root;
  `object-only-operation` and `host-declared-workspace` stay ephemeral (no
  root identity to register). Unknown kinds fail closed to ephemeral.
- Identity: `deriveWorkspaceId` (G1.1) over host-supplied installation,
  platform and volume namespaces, kind and canonical components (root, and the
  Git common dir for Git). The first incarnation id is derived from the
  workspace id, so two racing first observations write the same records and
  neither leaves an orphan. The incarnation starts `unknown`: observing a root
  is not replacement evidence (G8.6), so no durable state can attach
  (`canAttachDurableState` needs `confirmed`).
- Authorized root only: the workspace root must equal a root the grant was
  issued. A workspace discovered above the grant is not promoted here.
- Registration is create-only. An existing workspace is only touched:
  `lastObservedAt` moves forward by a generation-fenced write (new registry
  `touchObserved`, monotonic, bounded retry). A `replaced` incarnation is
  never revived by promotion. A missing incarnation record of an existing
  workspace is recreated under the workspace's recorded id.
- Fail closed: a quarantined workspace or incarnation record, a quarantine
  sibling of an absent workspace record, or an unreadable exclusion registry
  promotes nothing. The exclusion registry is read with `quarantine: false`.
- Authorization is re-checked (authenticate again, root still granted) after
  every await that precedes a write, and before returning any refusal that
  reveals store state (`excluded`, `workspace-unavailable`,
  `exclusions-unavailable`); a lost grant reports `authorization-lost`.
  Exclusion is re-checked after the write; a workspace excluded mid-promotion
  reports `excluded` (exclusion preserves records, nothing is deleted).
- The request crosses a trust boundary: it is deep-copied into null-prototype
  plain data once, validated for exact keys and string values, and never read
  again. The outcome is a fresh named-field projection with a strict guard
  `isPromotionOutcome` (no unknown, inherited or non-string-id fields).

## Acceptance criteria

- Positive: a Git workspace and a non-Git opened root register after the first
  successful read; the second operation does not create, it observes; both
  survive a restart with the same ids; no `.graft` in either target.
- Ephemeral: ad hoc file, failed operation, `no-store`, object-only register
  nothing and write nothing under home.
- Denial: excluded workspace, corrupt exclusion registry, quarantined workspace
  or incarnation, revoked grant, root the grant was not issued: no registration.
- Concurrency: racing first observations yield one workspace record and one
  incarnation; a revoke or exclude landing mid-promotion is honored.
- Output shape is closed.

## Non-goals

MCP/CLI wiring, observation leases, heuristic promotion, replacement
detection, workspaces discovered above the grant, host-declared workspaces,
cache writes.
