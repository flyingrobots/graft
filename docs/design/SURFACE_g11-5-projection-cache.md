---
title: "G11.5 Projection cache"
---

# G11.5 Projection cache

Source: roadmap slice G11.5 in
[SURFACE_graft-managed-workspace-store-roadmap.md](./SURFACE_graft-managed-workspace-store-roadmap.md),
issue flyingrobots/graft#191. Builds on the G11.4 envelope
([SURFACE_g11-4-projection-artifact-envelope.md](./SURFACE_g11-4-projection-artifact-envelope.md))
and the G4.x cache stack (incarnation, policy, epoch, retention).
Legend: SURFACE

## Hill

A stored document projection is reused only when the caller's current
authorization is still valid and every input of the projection still matches:
workspace, incarnation, view, policy and visibility context, source snapshot,
converter identity and version, and options. Anything else is a miss. A stored
record that cannot be trusted fails closed instead of being regenerated around.

## Interface

`src/cache/projection-cache.ts`: `createProjectionCache({ cache, views })`
where `cache` is a `RetainedCache` (policy, epoch floor, TTL and budgets stay
the G4 layers' job) and `views` is the `WorkspaceViewRegistry`.

- `get(credential, viewId, request)` and `put(credential, viewId, request,
  provenance)`. `request` is exactly `{ incarnationId, input, converter,
  options }`. The workspace and visibility context are never caller input:
  they come from the live grant through `views.describe`.
- The artifact ID is derived from the request (G11.4), so a changed source,
  converter, option, view or incarnation addresses a different slot. The stored
  record is then parsed with `parseStoredProjection` and re-checked with
  `checkProjectionAttach`.
- `get` returns `{ ok: true, status: "hit", artifactId, converter, provenance }`,
  `{ ok: true, status: "miss", reason }`, `{ ok: true, status: "quarantined" }`
  or `{ ok: false, reason }`. `put` returns `created`, `exists`, `refused` with
  a reason, `quarantined`, or `{ ok: false, reason }`.
- `assertProjectionCacheShape(result)` is the closed-shape check.

## Rules

- The request and provenance are deep-copied as plain data once and validated
  once; own `__proto__` keys survive the copy and are refused by validation.
  Malformed requests return `{ ok: false, reason: "invalid-request" }` before
  any store access.
- Authorization is read before the store is touched and again after every
  await. Any change of grant, epoch, scope or policy digest, or any refusal
  from the registry, returns `{ ok: false, reason }` and discloses nothing
  about store state. This holds for hits, misses, `exists`, refusals and
  quarantine alike.
- A record that exists under the key but fails projection parsing, or whose
  envelope disagrees with the key, is `quarantined`: fail closed, never serve
  or regenerate. The result carries no path.
- Only `projected` provenance is storable; `not_converted` and `refused` are
  rejected as invalid.
- Hits are fresh projections of parsed data, not the stored record.

## Acceptance criteria

- A put then get under the same view and inputs hits, across a new cache
  instance (restart).
- Different view, incarnation, source snapshot, converter version or hash, or
  options miss; a docs-only view never hits a projection from a broader view.
- A revoked, expired or re-scoped grant, or a raised capability floor, never
  hits, and a grant revoked mid-read gets only the authorization refusal.
- A forged or mismatched stored record is `quarantined`, not served.
- Concurrent puts of one projection yield one `created`.
- Invalid requests are refused without store access; outputs reject unknown,
  inherited and non-string-ID fields.

## Non-goals

- Tools (G11.6), clearing and retention integration (G11.7), orphan
  collection of superseded projections, naming which changed input caused an
  absent slot.

## Playback questions

- Can a revoked grant learn whether a projection exists?
- Does any changed input reuse an artifact?
- Can a corrupted record cause a silent re-conversion?
