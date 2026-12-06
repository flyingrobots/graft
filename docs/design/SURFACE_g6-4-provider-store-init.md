---
title: "G6.4 managed provider-store initialization"
legend: SURFACE
cycle: SURFACE_g6-4-provider-store-init
---

# G6.4 managed provider-store initialization

Issue: flyingrobots/graft#149. Contract: "Storage layout" and the
"Metadata never points to a partially initialized history store" invariant in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).
Builds on the G6.1 binding ([SURFACE_g6-1-history-binding-model.md](SURFACE_g6-1-history-binding-model.md))
and the G6.2 store claim.

## Hill

Graft can create and validate the managed provider store for a planned binding
(`workspaces/<ws>/history/<hb>/`) without activating anything: no binding
record, no store claim, no consent. G6.5 later composes it into activation.

## Decisions

- Module `src/mcp/provider-store.ts`, `createProviderStoreService({ root })`
  with `initialize(input)` and `validate(ref)`.
- Layout under the managed home: `history/<hb>/provider/` is an empty,
  adapter-owned directory; `history/<hb>/store.json` is the manifest
  (`schemaVersion`, `historyStoreId`, `historyBindingId`, `workspaceId`,
  `provider`, `state: "initialized"`).
- The manifest is written last, through the G6.1 record store (atomic
  replace, CAS generation, lock). A manifest therefore implies a complete
  store; a crash before it leaves a bare directory that `validate` reports as
  `uninitialized` and a retry completes.
- Initialization is idempotent: the same identity returns `already-initialized`
  (also under concurrent callers, which create exactly one manifest). A
  different `historyStoreId`, binding, workspace or provider for an existing
  manifest is refused (`ProviderStoreMismatchError`); stores are never merged
  by claimed ID.
- Secure creation: each directory is made `0700`, must be a real directory
  owned by the current user, and a symlinked component is refused. Files are
  `0600` (record store).
- The manifest guard rejects unknown fields; a record that parses but breaks
  the model reads as `invalid`, a quarantined record as `quarantined`.
- `validate` returns `absent | uninitialized | valid | invalid | quarantined`
  and never writes.

## Acceptance criteria

1. `initialize` creates the manifest and `provider/` with private modes and
   leaves the history binding absent and the store claim free.
2. Retry and concurrent initialization yield one store; a restart (fresh
   service) validates it as `valid`.
3. Denied: malformed IDs, mismatching re-init, symlinked path component,
   non-directory component.
4. Partial state (directory without manifest, manifest without directory,
   unknown manifest field, corrupt manifest) is never `valid`.
5. The initialized store is later activatable through G6.1.

## Non-goals

Activation, consent, maintenance (G6.5, G6.6); provider adapters writing into
`provider/`; repo-local stores (G9.4); public tools.
