# G4.1 - Artifact envelope

Issue: flyingrobots/graft#130. Contract: "Cache And History Visibility" and
"Incarnation-partitioned artifacts" in `SURFACE_graft-managed-workspace-store.md`
and the `artifact-envelope` record in
`schemas/graft-workspace-store-slice0.contract.json`. Builds on G1.5
incarnation records, G2.8 stable views and G2.10 receipts.

## Hill

Every durable derived artifact carries an envelope that names the workspace,
incarnation, stable view, visibility context digest, policy digest, per-input
snapshot and transform. An artifact can attach only to the exact view and
incarnation that produced it, so a docs-only view never receives source-wide
facts and a same-path replacement never reuses old artifacts.

## Decisions

- Module `src/cache/artifact-envelope.ts`: `buildArtifactEnvelope`,
  `parseArtifactEnvelope` and `checkArtifactAttach`. All pure; no I/O, so no
  node:path import. No cache storage, layout or serving exists yet (G4.2+).
- Fields: `schemaVersion: 1`, `artifactId`, `workspaceId`, `incarnationId`,
  `workspaceViewId`, `visibilityContextDigest`, `policyDigest`, `inputs`,
  `transform`. These are the contract's required fields. Each input is
  `{workspaceRelativePath, snapshot}`; a snapshot is `{fileIdentity, size,
  mtimeNs, sha256, stability}`.
- `mtimeNs` is a decimal string (nanosecond epochs exceed 2^53). `stability`
  must be `"stable"`: an unstable snapshot is never cached, so the builder and
  parser reject it.
- `artifactId` is `art_` plus 32 lowercase hex characters (the first 128 bits) of SHA-256 over the
  canonical CBOR of every other field. It is deterministic across restarts and
  differs when any field (including `incarnationId`) differs. It is not a G0
  frozen kind, so it is not in the ID codec (as for receipt IDs).
- `visibilityContextDigest` is the SHA-256 of the canonical CBOR of the
  context's `scopeDigest` and `policyDigest`. Grant ID and epoch are per
  session and are excluded so a cache outlives a session; grant-epoch
  revalidation is G4.5. `policyDigest` is copied from that context, so the two
  cannot disagree. The envelope stores digests only, never grant IDs, so it
  carries no credential.
- Inputs are sorted by UTF-8 byte order and unique. Paths pass
  `checkRootRelativePath`. The parser rejects unknown fields at every level.
- `checkArtifactAttach(envelope, expected)` returns `{ok: true}` or a reason:
  `workspace-mismatch`, `incarnation-mismatch`, `view-mismatch`,
  `visibility-mismatch`, `policy-mismatch`, `transform-mismatch`. Order is
  fixed. Any mismatch is a miss, never a filter.

## Acceptance criteria

- A docs-view caller cannot attach an envelope produced for a source-wide view,
  even when the facts exist.
- An envelope for incarnation A cannot attach under incarnation B with the same
  workspace, view, path, size and mtime.
- A changed view scope digest or policy is a miss; a new grant over the same view and policy still attaches.
- The envelope round-trips through JSON; unknown fields, bad IDs, unsorted or
  duplicate inputs and unstable snapshots are refused.
- `artifactId` is identical after a fresh build (restart) and under concurrent
  builds, and differs by incarnation.
- The envelope fields cover the contract's `artifact-envelope.requiredFields`.

## Non-goals

Cache storage and layout (G4.2), policy backend (G4.3), revalidating snapshots
against disk (G4.4), epoch invalidation (G4.5), path-level filtering of
aggregates (G4.6).
