---
title: "G4.4 Outline cache path"
---

# G4.4 Outline cache path

Source: roadmap slice G4.4 in
[SURFACE_graft-managed-workspace-store-roadmap.md](./SURFACE_graft-managed-workspace-store-roadmap.md),
issue flyingrobots/graft#133. Builds on G3.6
([SURFACE_g3-6-file-outline](./SURFACE_g3-6-file-outline.md)), the G4.1
artifact envelope and the G4.2/G4.3/G4.5/G4.8 cache stack. Sibling of the G11.5
projection cache, which it mirrors for source-file outlines. Legend: SURFACE

## Hill

A stored single-file outline is reused only when the caller's current
authorization is still valid and the file the caller observed now is the file
the outline was derived from. A docs-only view never receives an outline stored
by a source-wide view, and a same-path replacement never reuses the old
outline. A stored record that cannot be trusted fails closed.

## Interface

`src/cache/outline-cache.ts`: `createOutlineCache({ cache, views })`, where
`cache` is a `RetainedCache` and `views` the `WorkspaceViewRegistry`.

- `get(credential, viewId, request)` and `put(credential, viewId, request,
  outline)`. `request` is exactly `{ incarnationId, input, parser }`: `input`
  is the G4.1 `{workspaceRelativePath, snapshot}` the caller observed now, and
  `parser` is `{ name, version }`. Workspace and visibility context come from
  the live grant, never from the caller.
- Revalidation against the file on disk is the caller's observation: the
  snapshot (identity, size, mtime, digest) is part of the artifact ID, so any
  changed or replaced file addresses a different slot. A snapshot with a null
  digest is not cacheable by this path: the outline is only reusable when the
  content digest is known, because size and mtime alone can repeat.
- `outline` is the G3.6 projection: `{ outline, jumpTable, partial }`.
- Results: `get` returns `hit` (with `artifactId`, `parser`, `outline`),
  `miss`, `quarantined` or `{ ok: false, reason }`; `put` returns `created`,
  `exists`, `refused`, `quarantined` or `{ ok: false, reason }`.
  `assertOutlineCacheShape` is the closed-shape check.

## Rules

- Caller input is deep-copied once as plain data and validated once. Own
  `__proto__` keys survive the copy and are refused. Malformed requests return
  `invalid-request` before any store access.
- The view's scope must provably contain the file (same algebra as G3.3);
  otherwise the refusal is `not-granted` and no store access happens.
- Authorization is read before the store and again after each await. Any
  change, or any registry refusal, yields the authorization refusal alone, so a
  revoked caller learns nothing of store state, on hits, misses, `exists`,
  refusals and quarantine alike.
- A record under the key that fails parsing, or whose cache envelope, key,
  inputs or transform disagree, is `quarantined`: never served, never
  regenerated around. The read path never mutates the store.
- The transform is `{ name: "file-outline", version: <digest of parser> }`, so a
  new parser identity addresses a new slot.
- Only a delivered outline is storable. Hits are fresh projections of parsed
  data, not the stored record.

## Acceptance criteria

- Put then get hits across a new cache instance (restart).
- A docs-only view cannot get an outline stored by a source-wide view and
  cannot put or get a path outside its scope.
- A same-path replacement (new identity, size, mtime or digest) misses.
- A different parser name or version, incarnation or view misses.
- Revoked, expired, re-scoped or policy-changed grants never hit, and a grant
  revoked mid-read gets only the refusal. A policy of `no-store` stores
  nothing.
- A forged, mismatched or malformed stored record is `quarantined`.
- Concurrent puts of one outline yield one `created`.
- Outputs reject unknown, inherited and non-string-ID fields.

## Non-goals

Wiring into the `file_outline` tool, `graft_map` caching, orphan collection of
superseded outlines, naming which changed input caused a miss.

## Playback questions

- Can a docs-only view receive source-wide facts that already exist?
- Does a replaced file ever reuse an old outline?
- Can a revoked grant learn whether an outline exists?
