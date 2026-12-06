# G4.3 - Cache policy backend

Issue: flyingrobots/graft#132. Contract: "V1 cache policies" in
`SURFACE_graft-managed-workspace-store.md`. Builds on G4.1 (artifact envelope)
and G4.2 (incarnation cache, `src/cache/incarnation-cache.ts`).

## Hill

A workspace's `retention.cachePolicy` decides whether any durable derived
artifact is written or served: `metadata-only` and `no-store` write and serve
none, `derived-content` allows outlines, documents and maps, and a sensitive
input is never cached under any policy. Raw reads have no cache kind, so they
are never cached.

## Decisions

- Module `src/cache/cache-policy.ts`: `CachePolicy`, `readRetentionCachePolicy`,
  `createWorkspaceCachePolicySource` and `createPolicyCache`.
  `createPolicyCache` wraps an `IncarnationCache`; every durable cache access
  goes through it.
- Policy source is the workspace metadata record. Resolution fails closed:
  an unregistered workspace, a missing or unknown `cachePolicy`, or an
  inherited (non-own) field resolves to `no-store`. A quarantined metadata
  record is not defaulted: `put` and `get` return `quarantined` with the
  quarantine path, because losing the record would otherwise silently widen
  or narrow what is stored.
- `no-store` and `metadata-only` refuse `put` (`policy-no-store`,
  `policy-metadata-only`) and miss `get` with the same reason without reading
  the cache, so artifacts written earlier under a wider policy are not served
  after the policy narrows. Nothing is deleted here (retention is G4.8).
- Sensitive inputs: an envelope with any input path that
  `isConfidentialPath` flags is refused on `put` and missed on `get` with
  `sensitive-input`, under every policy. A stored artifact is re-checked on
  read, so a planted or pre-classification artifact is not served and its
  payload is not returned.
- Unknown kinds (including `raw`) throw `RangeError` before the policy is
  consulted. Non-string IDs throw and write nothing.
- The workspace registry's retention guard accepts the three policy values.
  No new `node:path` import.
- The policy is read per call; a restart needs no state beyond the metadata
  record. Policy is decided at call entry: a `put` already past the check when
  the policy narrows still lands, and the narrowed policy stops it being served.

## Acceptance criteria

- `derived-content` stores and serves; `metadata-only` and `no-store` write no
  file and serve nothing, including previously stored artifacts.
- A `.env` input is refused under `derived-content`, and a planted artifact for
  one is not served.
- Unregistered workspace, unknown value and inherited field resolve to
  `no-store`; quarantined metadata reports `quarantined` for put and get.
- Policy survives restart (fresh source and cache over the same root).
- Concurrent puts in workspaces with different policies, interleaved by a
  latch, write only where allowed; concurrent same-artifact puts create once.
- The goalpost gate holds: the G4.2 docs-view and same-path-replacement tests
  still pass through the wrapper.

## Non-goals

Setting or migrating the policy (admin surface, G2/G8), revalidation (G4.4),
epoch invalidation (G4.5), aggregate provenance (G4.6), deletion and retention
(G4.8), inspection (G4.9).
