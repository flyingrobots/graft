---
title: "G9.6 portable attachment validation"
legend: "SURFACE"
cycle: "G9.6"
source_backlog: "flyingrobots/graft#177"
---

# G9.6 portable attachment validation

Issue: flyingrobots/graft#177. Contract: "History store identity" and
"Repo-local WARP Safety" in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).
Builds on G9.5 ([SURFACE_g9-5-initialize-and-bind.md](SURFACE_g9-5-initialize-and-bind.md)),
the G9.1 reader and the G1.5 incarnation records.

## Hill

A second clone that carries a repo-local `.graft` manifest maps to its own local
workspace only after Graft validates the claim: the operator named the expected
`historyStoreId`, this checkout's incarnation is `confirmed` for this root, and
the provider store content passes the hostile-input walk. Matching IDs alone
never attach anything.

## Decisions

- New module `src/mcp/repo-local-attach.ts`: `createRepoLocalAttachService`
  with `attach` (writes the local binding record) and `validate` (the same
  checks, no write, no quarantine).
- Input is a flat, closed shape: `credential`, `workspaceId`,
  `incarnationId`, `repoRoot`, `expectedHistoryStoreId`. It is copied once into
  a null-prototype object through own data descriptors (accessors, inherited
  and unknown keys, including an own `__proto__`, are refused) and never
  re-read.
- The manifest is a claim. The `historyBindingId` of the new mapping comes
  from the validated manifest `providerDir`, not from the caller. The
  manifest `historyStoreId` must equal `expectedHistoryStoreId` (supplied out
  of band by the operator), else `STORE_ID_MISMATCH`.
- Authorization: `workspace-manage-history` / `relink` (the contract names
  relink as "attach ... after validation"). It is checked against the
  workspace before the store is touched, against workspace plus claimed
  binding once the manifest is read, and again before any refusal that
  reveals store state is returned, so a revoked grant learns nothing.
- Incarnation: the record is read by key without quarantining, fails closed on
  quarantine, must be `confirmed`, and its `evidence.canonicalRoot` must equal
  the real path of `repoRoot`.
- Store content: the provider directory must be a real, user-owned directory
  chain below `.graft`; it passes the G9.1 stable walk (no symlinks, special
  files, hard links, bounds, unchanged during the read). A SHA-256 content
  digest over relative paths and file bytes is computed inside the stable
  read and returned as evidence.
- Mapping: the local binding record has the G9.5 shape and is created with
  `expectedGeneration: 0`. After the write, the manifest, incarnation and
  content digest are re-checked; if any changed the result is a refusal and
  the inert record is left in place (it grants nothing: consumers re-check the
  incarnation, and deleting would need a non-reusable identity). An existing
  identical binding is `already-attached`; a different one is
  `BINDING_CONFLICT`.
- Results and refusals are fresh named-field projections with fixed detail
  strings. Nothing from the manifest or store is echoed.

## Acceptance criteria

1. A second installation attaches a clone's manifest after validation and the
   binding equals what G9.5 would have written.
2. No attach on: unconfirmed, replaced, unknown or absent incarnation;
   incarnation for another root; quarantined incarnation or binding; wrong
   expected store ID; absent or invalid manifest; symlinked `.graft` or
   provider directory; planted symlink, FIFO or hard link in the store.
3. Unauthorized and revoked callers get `NOT_AUTHORIZED` and no store detail.
4. `validate` never writes or quarantines.
5. Concurrent identical attaches converge; a store change between validation
   and write is refused.
6. Malformed input (unknown, inherited, accessor, non-string, own `__proto__`)
   is refused before the store is read.

## Playback questions

- Does a matching `historyStoreId` attach on its own? No.
- Can a replaced incarnation attach old history? No.
- Can a caller choose the binding ID? No, it comes from the validated manifest.

## Non-goals

Public tool, relink of a moved checkout, deletion (G9.7), migration (G9.8),
cross-binding duplicate-store detection, consuming the digest in provider
activation.
