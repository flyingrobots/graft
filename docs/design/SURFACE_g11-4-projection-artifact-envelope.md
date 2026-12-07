---
title: "G11.4 Projection artifact envelope"
---

# G11.4 Projection artifact envelope

Source: roadmap slice G11.4 in
[SURFACE_graft-managed-workspace-store-roadmap.md](./SURFACE_graft-managed-workspace-store-roadmap.md),
issue flyingrobots/graft#190. Builds on the G4.1 envelope
([SURFACE_g4-1-artifact-envelope.md](./SURFACE_g4-1-artifact-envelope.md)), the
G4.2 incarnation cache and the G11.3 page provenance
([SURFACE_g11-3-page-provenance.md](./SURFACE_g11-3-page-provenance.md)).
Legend: SURFACE

## Hill

A document projection is stored under the incarnation and view that produced
it, and its envelope records the source snapshot, the converter identity and
version, the projection options and the policy context. A projection can attach
only when every one of those still matches, and the reason for a miss names
which input changed. Nothing here fetches, converts or serves; it is the record
G11.5 will cache against.

## Interface

`src/cache/projection-envelope.ts`, pure, no I/O and no `node:path`.

- `buildProjectionEnvelope(params)` builds the envelope, throwing `RangeError`
  on any invalid input. `params` is deep-copied once as plain data and
  validated; the caller's object is never read again.
- `parseProjectionEnvelope(value)` deep-copies, validates once and returns a
  fresh envelope or `null`.
- `checkProjectionAttach(envelope, expected)` returns `{ ok: true }` or a reason.
- `toStoredProjection(envelope, provenance)` and
  `parseStoredProjection(value, artifactId)` make and read the stored record.

Envelope fields, named and exact: `schemaVersion: 1`,
`kind: "document-projection-envelope"`, `sourceFormat: "pdf"`, `converter`
`{ name, version, sha256 }`, `options`, `optionsDigest`, and `artifact`, a G4.1
`ArtifactEnvelope` with exactly one input (the source snapshot) and transform
`{ name: "document-projection", version }`. The transform version is derived
from the converter identity and the options digest, so the G4.1 artifact ID,
which hashes the transform, changes whenever the converter or options change.
The parser recomputes it and refuses any disagreement.

`options` is `{ projection: "page-provenance", convertedFormat: "text",
limits: { timeoutMs, maxOutputBytes, maxMemoryBytes } }`: the inputs that can
change the output. `optionsDigest` is SHA-256 over their canonical CBOR.

## Partition

Storage reuses the G4.2 layout, kind `documents`, under
`workspaces/<workspace>/incarnations/<incarnation>/cache/documents/<artifact>.json`.
The artifact ID covers the view ID, so two views of one document never share a
record, and a new incarnation at the same path starts empty. The stored record
is `{ envelope, payload }` where the G4.2 `envelope` is `artifact` and the
payload is `{ projection, provenance }`: the full projection envelope and the
G11.3 `projected` record. `parseStoredProjection` requires the key to match the
artifact ID, the converter in the provenance to match the envelope and the
provenance text hash to be well formed. Anything else returns `null`; the
caller (G11.5) treats `null` for a key that exists as quarantine and fails
closed rather than serving or regenerating around it.

Only `projected` provenance is storable. `not_converted` and `refused` results
are never cached.

## Attach reasons

Fixed order: `workspace-mismatch`, `incarnation-mismatch`, `view-mismatch`,
`policy-mismatch`, `visibility-mismatch`, `source-mismatch`,
`converter-mismatch`, `options-mismatch`. Any mismatch is a miss, never a
filter.

## Acceptance criteria

- Envelope records source snapshot, converter name/version/executable hash,
  options and policy and visibility digests, and carries no grant ID.
- Different view, incarnation, source snapshot, converter version, converter
  executable hash or options give a different artifact ID and a named miss.
- Parser rejects unknown, inherited, accessor and non-string-ID fields, an
  inconsistent transform or options digest, and a forged artifact ID.
- Outputs are fresh: mutating inputs or outputs after a call changes nothing;
  a getter on the caller's params is read at most once.
- A stored record under another key, with a mismatched converter, or with a
  non-`projected` provenance parses to `null`.
- The record round-trips through the G4.2 incarnation cache.

## Non-goals

- Cache reads, reuse and revalidation (G11.5), tools (G11.6), retention
  integration (G11.7), source hashing, OCR, other formats.

## Playback questions

- Does changing the converter version or an option ever reuse an artifact?
- Can a docs-only view attach a projection recorded under a broader view?
- Does a stored record read by one key ever describe another artifact?
