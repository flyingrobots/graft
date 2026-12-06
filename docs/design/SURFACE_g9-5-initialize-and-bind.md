---
title: "G9.5 initialize and bind"
legend: "SURFACE"
cycle: "G9.5"
source_backlog: "flyingrobots/graft#176"
---

# G9.5 initialize and bind

Issue: flyingrobots/graft#176. Contract: "History store identity" and
"Repo-local WARP Safety" in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).
Builds on the G9.4 plan ([SURFACE_g9-4-repo-local-track-plan.md](SURFACE_g9-4-repo-local-track-plan.md)),
the G9.1 reader ([SURFACE_hardened-repo-local-reader.md](SURFACE_hardened-repo-local-reader.md))
and the G6.5 journal-driven activation (`src/mcp/activation.ts`).

## Hill

An authorized, approved repo-local plan creates the portable `historyStoreId`
in a repo-local manifest and a local binding that maps this installation's
workspace to that store, in one idempotent operation that survives a crash at
any step. Nothing path-derived is written into the portable manifest.

## Decisions

- New module `src/mcp/repo-local-init.ts`: `createRepoLocalInitService`.
  `initialize` takes the G9.4 plan, a credential, an idempotency key, the
  repository root and the binding ids (`historyStoreId` is supplied by the
  caller, as in G6.5, so a retry reuses it).
- Gate order: input shape, plan must be a repo-local track plan for this
  binding whose `effects.targets` equal the exact expected write targets,
  then `authorizeRepoLocalTrackPlan` (live `workspace-mutate-target`), then
  the G5.4 journal (plan freshness, fence, idempotency). Nothing is written
  before all pass.
- Writes, in order: the provider directory and `.graft/manifest.json` in the
  target, then the local binding record `workspaces/<ws>/history/<hb>/binding.json`.
  The binding record is the commit point and is created with
  `expectedGeneration: 0`.
- The manifest holds only `schemaVersion`, `kind`, `historyStoreId`,
  `provider` and `providerDir`. It holds no workspace ID, binding path or
  host path, so two clones of one repository share it unchanged. Its
  `providerDir` is `history/<hb>/provider`, matching the plan's write target.
- The manifest is created exclusively: the bytes go to a temp file in
  `.graft`, then `link` publishes them (EEXIST means a rival won). A reader
  never sees a partial manifest. An existing manifest is never overwritten or
  adopted: same `historyStoreId`, provider and `providerDir` is the idempotent
  retry; anything else is refused (`MANIFEST_CONFLICT`). A malformed manifest
  is refused too. Attaching to a store because claimed IDs match is G9.6.
- Target safety: `.graft`, `.graft/history`, `.graft/history/<hb>` and the
  provider directory must be real directories (lstat, no symlink) owned by the
  current user; the manifest must be a regular file read with `O_NOFOLLOW`
  and a size bound. The repository root must be an existing real directory.
- Restart: `reconcile` probes prepared journal records. The binding record
  matching the operation's subject is `applied`; absent is `not-applied`;
  quarantined or foreign is `indeterminate`. Retrying the same key after a
  crash before the binding finishes the operation.
- The binding record is read by key, fails closed on quarantine, rejects
  unknown, inherited and non-string fields, and its internal IDs must match
  its key.
- Provider directory content (the WARP store itself) is created by the
  provider adapter at activation (G6.5); this slice creates the directory and
  manifest only.

## Acceptance criteria

1. Success writes exactly the planned targets and no others; the manifest has
   the closed key set and no local identity.
2. Denied before any write: no or wrong capability, revoked grant, managed
   plan, plan for another workspace or binding, tampered targets, expired plan.
3. An existing different manifest, malformed manifest, symlinked `.graft` or
   inner directory, and a quarantined binding record are refused with no
   change.
4. Crash after the manifest and before the binding: retry completes;
   reconcile reports it. Same key replays; reused key with another plan is
   refused.
5. Two concurrent initializers with different store IDs: exactly one manifest
   wins and the loser writes no binding. Two with the same inputs converge.
6. A second clone's `.graft` manifest is read back unchanged by a different
   installation home.

## Playback questions

- Does the manifest contain anything derived from a local path? No.
- Can a plan approved for managed history write the target? No.
- Can a crash leave a binding without a manifest? No, the binding is last.

## Non-goals

Attachment validation (G9.6), deletion (G9.7), migration (G9.8), provider
store content, public tools, cleanup of an orphan temp file after a crash
(harmless and ignored).
