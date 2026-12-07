# G4.9 - Cache inspection

Issue: flyingrobots/graft#138. Contract: "Data Retention And Privacy" and
"Exclusion precedence" (status/inspection allowed with control-plane authority)
in `SURFACE_graft-managed-workspace-store.md`. Builds on G2.9 (scoped
disclosure), G4.5 (epoch floors) and G4.8 (retention, budgets).

## Hill

A session can ask what the derived cache holds and learns only what its grants
cover, with no source path, snapshot, payload or hidden count. Inspection is
read-only and adds no deletion path; clearing stays the reviewed G5.6 prune.

## Decisions

- Module `src/cache/cache-inspection.ts`: `createCacheInspector({ root, now,
  sessions, capabilities, views, viewBudgetBytes?, globalBudgetBytes?,
  isExcluded? })` with two calls:
  - `inspectView(credential, viewId, incarnationId)`: authorized exactly as
    `WorkspaceViewRegistry.describe` (any `workspace-read` + `status` on that
    view). Reports only artifacts whose envelope view is that view.
  - `inspectWorkspace(credential, workspaceId, incarnationId)`: needs
    `workspace-read` + `status` on the workspace resource. A view-only grant
    (for example docs-only) is `not-granted`, so source-wide facts never reach
    it even though they exist on disk.
- Unknown and not-granted are one `not-granted`; a malformed ID is
  `invalid-request` before any lookup; auth failures pass through.
- Redacted artifact entry: `{kind, artifactId, bytes, transform, inputCount,
  state}` where `state` is `servable`, `expired`, `stale-epoch` or
  `excluded-input` (same priority as G4.8 maintenance). No input path,
  snapshot, payload, digest or grant data. State is stored-record state; it does
  not claim the source is unchanged (the envelope snapshot still gates
  attach, so a same-path replacement cannot reuse old artifacts).
- View result: `{scope: "view", viewId, artifacts, usage: {bytes,
  budgetBytes|null}}`. Workspace result: `{scope: "workspace", workspaceId,
  views: [{viewId, artifactCount, bytes}], usage: {bytes, budgetBytes}}` plus
  the global tier only when a global budget is configured. A view result
  carries no workspace or global totals and no sibling view.
- Fails closed: a quarantined metadata or floor record returns `quarantined`;
  an incarnation that cannot attach returns `incarnation-not-attachable`; bad
  retention returns `retention-invalid`.
- Age and expiry are judged after the scan await, and the authorization
  (live context, or capability) is re-checked after it: a grant revoked or
  re-scoped during the scan yields `not-granted`, never a stale disclosure.
- Outputs are fresh named-field projections; the credential and IDs are read
  once. `assertCacheInspectionShape` is a closed-shape check applied in tests.
- G4.8 scan helpers are exported from `cache-retention.ts` for reuse. No new
  `node:path` import. No deletion, no write.

## Acceptance criteria

- A docs-only view grant inspects its view but cannot inspect the workspace,
  and its result has no entry from a sibling (src) view.
- Workspace authority sees per-view summaries and workspace usage.
- Entries carry states for expired, below-floor and excluded artifacts.
- Revocation mid-inspection discloses nothing.
- Quarantined floor/metadata fails closed; results pass the closed shape.
- Inspection leaves the store byte-identical.

## Non-goals

MCP tool wiring, inspection of observations/journals/consent receipts, any
deletion or clearing, cross-incarnation listing.
