---
title: "G8.3 forget plans"
legend: SURFACE
cycle: SURFACE_g8-3-forget-plans
---

# G8.3 forget plans

Issue: flyingrobots/graft#165. Contract: "Exclusion, preservation, and
deletion", "Normative state transitions" and "Forget" in
`SURFACE_graft-managed-workspace-store.md`; roadmap row G8.3. Builds on the
G5.1 plan, G5.3 precondition engine, G5.4 journal, G5.6 prune consumer pattern,
G5.7 commit engine and the G8.1 exclusion registry.

## Hill

Forget is planned first and mutates nothing. Committing the reviewed plan
deletes exactly the reviewed Graft-managed registry, cache and history records
of one workspace, never a record outside the set, never twice, and a restart
mid-commit rolls forward or quarantines. The plan separately discloses the
audit residue that survives and the exclusion posture, and forget never changes
exclusion policy.

## Decisions

- Module `src/mcp/workspace-forget.ts`: `createWorkspaceForgetter`
  (`plan`, `commit`, `executor`, `reconcile`). `executor` is the G5.7
  `OperationExecutor` for `forget`, so the generic and `workspace_forget`
  commit paths run the same code. Public tool wiring and CLI are out of scope.
- Request: exactly `{ workspaceId, incarnationId, select }`, `select` exactly
  `{ registry, cache, history }` booleans. The caller object is copied once into
  a null-prototype object with `defineProperty` (an own `__proto__` key survives
  to validation and is rejected as unknown). `incarnationId` is the incarnation
  the operator reviewed; it satisfies the plan schema and the approval binding,
  while the plan covers every incarnation of the workspace.
- Authorization is a required host seam `authorize(workspaceId)`. It runs before
  planning and again before any result that reveals store state (a plan, a
  blocker list, a stale `changed` list); a denial returns only `UNAUTHORIZED`.
  Commit also asks under the posture lock right before the fence moves, and a
  denial there deletes nothing. If authority lapses after that, the caller gets
  `{ status: "undisclosed", reason: "AUTHORITY_LAPSED" }`: the operation ran and
  may have deleted records, but no detail is returned. It does not mean complete:
  some targets may have failed, so a caller must regain authority and plan again to
  learn what is left. To the commit engine this
  is a commit whose result is `{ undisclosed: "AUTHORITY_LAPSED" }`, not a refusal.
- Targets are exact names, none an absolute path: `registry/workspace`,
  `registry/incarnation/<id>`, `registry/view/<id>`, `registry/observation/<id>`,
  `cache/<incarnation>/<kind>/<artifact>`, `history/<binding>/binding`,
  `.../maintenance`, `.../session` (session-bound maintenance), `.../manifest`,
  `.../repo-local-binding` (the managed record only; the target repository's
  `.graft` stays), `.../claim/<store>`, `history/consent/<id>`.
  Every record is read by key with an identity guard (its own IDs equal the
  path's), `failClosedOnQuarantine` and `quarantine: false`, so planning and
  observing never move anything aside. History records (binding, manifest, claim,
  maintenance registration and session, repo-local binding, consent authority) must also pass the model check of
  the service that owns them, so forget never plans a record that service rejects.
- Store claims are found through bindings and, because activation writes the claim
  before its binding, also by the `workspaceId` inside each claim. An unnamed claim
  is a target like any other (generation and digest). Any binding the plan did not
  name makes a plan with history targets stale: an activation that finished after
  review reuses its manifest, registration and consent unchanged, so their digests
  do not show that they are in use. A claim
  whose owner cannot be read may belong to another workspace, so it does not block;
  it is disclosed once, unnamed, as `history-claim-unreadable`.
- Registry metadata (`metadata.json` of the workspace and of each incarnation)
  is not always a record-store envelope (the registry writes plain JSON), so it
  is fingerprinted as raw bytes (SHA-256) with a check that its identity fields
  match its path and that it passes the registry schema for its writer format
  (plain registry JSON, or a record-store envelope with a valid body), and removed only while the fingerprint still matches, under
  both locks its writers take: the record lock (incarnation records), then the
  registry's own workspace lock (`workspace-registry.ts`, an already
  allowlisted boundary). Other targets use record generations plus a content
  digest of the record data, checked under the record lock on removal, because a
  generation restarts at 1 when a deleted record is recreated. A digest-guarded
  removal that meets an invalid record refuses and leaves it in place.
- No directory below the managed root is followed if it is a symlink: the record
  store checks every parent for reads, listings and removals, as it always did for
  writes, and registry metadata uses the same check. Node has no `openat`, so a
  directory swapped between the check and the unlink remains a gap.
- Fail closed: a quarantined, malformed or mismatched record, or a quarantined
  copy (even beside a valid record), in a selected category refuses planning with
  `STATE_UNREADABLE` and the target names, a copy as `<category>/quarantined`. A history category with a binding that is `active` while the
  workspace is not excluded refuses `HISTORY_ACTIVE` (maintenance must be paused
  or fenced by exclusion first). A non-empty provider directory refuses
  `PROVIDER_DATA_PRESENT`: the record store cannot delete an opaque provider tree
  (purge, G8.4, owns that). A durable maintenance
  grant that is not revoked refuses `GRANT_NOT_REVOKED`, even if it expired: the
  record would otherwise authorize maintenance once the same binding ID is tracked
  again, and deleting it would lose the revocation epoch. The operator revokes it
  first. Commit (`changed: ["grant:not-revoked"]`) and recovery (quarantine) check
  again under the posture lock, which `installGrant` also takes. An unreadable exclusion registry refuses
  `EXCLUSION_UNREADABLE` because the posture cannot be disclosed.
- Plan: operation `forget`, targets sorted by the G5.1 builder, `writeTargets`
  equal to targets, no target-repo mutation, `retainedArtifacts` the exact names
  of unselected categories. Preconditions: `fenceGeneration`, `exclusion`
  (`allowed` or `excluded`), `generations`, `digests`, `fingerprints`. A change of
  exclusion posture makes the plan stale, so the reviewed disclosure stays true;
  posture is read again after the fence write (refusing before any deletion) and
  on recovery (quarantining instead of finishing). Exclusion changes and forget
  are serialized on one per-workspace posture lock
  (`exclusions/posture/<workspaceId>.json`, the record store's owner-token lock):
  `exclude`/`include` hold it for the change, and forget commit and recovery hold
  it from the posture recheck through the last deletion, so an include for the
  workspace waits until the reviewed set is gone. The lock goes stale after 30 s,
  so its holder confirms and renews it while it rechecks the plan, before the fence
  moves and before every removal; the posture is also read again before each binding
  or claim. A lock past the stale bound counts as lost even if nobody has taken it.
  On loss, commit refuses if the fence has not moved (`changed: ["lock:exclusion-posture"]`);
  otherwise it removes nothing more and reports the rest as failed (`partial`). A
  process suspended between that check and the unlink remains a gap (#544). Removing a claim also holds the store's lifecycle lock
  (`history-store-locks/<historyStoreId>.json`), which activation holds from
  claiming the store through creating the binding. Lock order is the posture lock,
  then the store lock, then record locks. Unreadable records and failed
  directory listings are classified by category: they block only a selected
  category, and an unselected one discloses them in `retainedArtifacts` (a failed
  listing as `<category>/unlisted`). A plan past the commit parser's node bound
  refuses `PLAN_TOO_LARGE`. A binding is removed
  before what it depends on. In commit and in recovery, its registration, session,
  manifest and claim go only once it is absent, and a consent authority only once no
  binding cites it, so a binding that could not be removed, or was activated
  meanwhile, keeps them all. What stays behind still names the workspace, so a fresh
  plan finds it. Two gaps remain. First, activation does not take the posture lock, so any
  activation already past its prerequisite steps (manifest, consent, registration)
  when forget deletes them is exposed, even if its binding appears after the last
  unlink. Commit can then return `partial` and leave an active binding without its
  registration, or without registration and manifest, while its consent is still
  valid; or it can return `committed` while a paused binding and its claim remain
  without consent, registration or manifest. Such a binding is inert, because
  maintenance needs the registration, and forgetting again cleans it up (an active
  one must be paused first). Second, an activation confirms the store lock right before it creates the binding, so one
  suspended past 30 s exactly there can create a binding whose claim is gone.
- Residual disclosure (`residualRecords`): consent audit receipts of the
  workspace (read-only scan, unreadable ones disclosed as
  `consent-audit-unreadable` with absolute paths assumed, including one whose
  file mode or owner is refused or that the consent service would reject), plus the operation
  plan, operation journal, commit claim and forget fence, and when present the
  cache prune fence, the cache epoch floors (`cache-epoch-floor`, kept because a
  floor only guards against stale writes), the exclusion entry
  (`exclusion-entry`) and revoked grants (`maintenance-grant`, named in
  `retainedArtifacts` as `history/<binding>/grant`). Every other entry in the workspace directory that forget
  does not know is kept, named in `retainedArtifacts` as `unrecognized/<path>` and
  disclosed as `unrecognized-record` with absolute paths assumed. Lock files hold
  only random tokens and are not listed. `retentionDays: 0` means no automatic expiry. No tombstone
  is kept. Empty store directories may remain; they hold IDs, no records.
- Fence: record `forget-fences/<workspaceId>.json` outside the forgotten tree
  (a fence inside it would be deleted and its generation restart). Commit runs
  `journal.execute`; inside `apply` `guardedCommit` rechecks fence, exclusion and
  every target's generation or fingerprint; any difference refuses
  `OPERATION_PLAN_STALE` and deletes nothing. Expiry is judged by a clock reading
  taken after those reads. Apply bumps the fence by CAS, then
  deletes in dependency order (a binding before what it depends on, workspace metadata last). A
  failed removal is reported in `failed` (status `partial`); the plan is spent. A
  target that vanishes after the recheck counts as failed, because this commit did
  not delete it; only recovery accepts an absent target as done.
- Outputs are fresh named-field projections (`deleted`, `failed`, `exclusion`,
  `targets`); stored journal results are re-validated on replay.
- Restart: probe fence unchanged is `not-applied`; advanced by this operation is
  roll-forward of the remaining subject at the reviewed generation or
  fingerprint; any other state is `indeterminate` and quarantines.
  Recovery holds the posture lock from its first fence read through its journal
  verdict, so a forget that commits while it waits supersedes it, and a live commit
  is never aborted: its operation is reported `pending` and left for a later pass.
  After a quick restart the dead process's lock is also still fresh, so its operation
  is `pending` until the lock goes stale (30 s). Nothing schedules that later pass:
  the host must call `reconcile` again whenever a report lists `pending`, and until
  then a retry of the commit answers `IN_PROGRESS`. If recovery records the outcome
  before a commit that has just released the lock, the commit returns that record.
  The reverse also happens: when a commit settles its record between recovery's
  re-read and its verdict write, `reconcile` throws `RecordGenerationConflictError`.
  Nothing is lost, and calling it again works.
  A commit whose operation recovery aborted before it got the lock refuses before
  the fence moves. A reviewed binding that exists again in another state was
  activated anew: recovery keeps it and its claim, manifest and maintenance records,
  because some of those carry no timestamp and an identical replacement cannot be
  told from the reviewed record.
- All journal consumers share one journal directory, so each reconciles only the
  prepared records whose fence resource it owns (forget: `forget-fences/`) and
  leaves the rest for their owners.
- Approval (G5.2) and consent (G5.5) are enforced by the G5.7 engine before
  `commit`.

## Non-goals

Include and exclude plans (G8.2), purge (G8.4), registry prune (G8.5),
replacement quarantine (G8.7), forgetting corrupt or quarantined state (needs an
operator repair path), deleting provider data trees, repo-local `.graft`
removal, tombstone-retaining mode, tool and CLI wiring. No new production
`node:path` import.

## Acceptance

Plan mutates nothing (including a corrupt record, which stays in place);
commit deletes exactly the plan set and leaves unselected categories, other
workspaces, other incarnations' unselected state, exclusion entry and audit
receipts; an artifact that appears after planning survives; stale generation,
changed fingerprint, vanished target, fence move, exclusion change and expired
plan refuse with no deletion; retry replays; concurrent commits of one plan
delete once; rival plan refused; crash after fence bump rolls forward, crash
before bump aborts; indeterminate quarantines; unreadable state, active history,
provider data and unreadable exclusion registry refuse; authorization denial,
including a denial arriving mid-plan, reveals nothing; hostile request shapes
(unknown, inherited, `__proto__`, non-boolean) are rejected; the exclusion
entry is unchanged by forget and an excluded-and-forgotten location stays
excluded.
