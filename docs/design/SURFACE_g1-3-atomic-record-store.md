---
title: "G1.3 atomic record store"
legend: SURFACE
cycle: SURFACE_g1-3-atomic-record-store
---

# G1.3 atomic record store

Issue: flyingrobots/graft#105. Roadmap:
[SURFACE_graft-managed-workspace-store-roadmap.md](SURFACE_graft-managed-workspace-store-roadmap.md)
(G1.3). Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Concurrent CLI/daemon writes": generation fencing and atomic replacement;
"Corrupt metadata": quarantine, do not guess). Builds on G1.1 (#103), which
established private Graft-home directories and owner checks.

## Hill

Any later registry slice (G1.4 and after) can persist one JSON record under
Graft home such that a crash or a concurrent writer never leaves a torn,
silently overwritten or silently dropped record.

## Decisions

- New module `src/mcp/record-store.ts`, independent of
  `workspace-registry.ts`. G1.4 adopts it; this slice does not rewrite the
  G1.1 writers, to keep the change reviewable.
- On-disk record is an envelope: `{ schemaVersion: 1, generation, data }`.
  An absent record has generation 0.
- `write(relPath, data, { expectedGeneration })` takes a per-record lock
  (`<record>.lock` directory, stale-lock takeover), compares the current
  generation with the expected one, and fails with
  `RecordGenerationConflictError` on mismatch (compare-and-set). On success
  the stored generation is expected + 1.
- Atomic replacement: write a private (0600) temp file in the same
  directory, fsync it, rename over the record, fsync the directory. The
  directory fsync is best effort where the platform cannot open a directory
  (Windows). There is no weaker fsync mode.
  Quarantine renames are also followed by a best-effort directory fsync.
  Locks are a file holding an owner token (`src/mcp/owner-token-lock.ts`).
  The lock is never vacated while live: acquire is `link`, stale takeover is
  an atomic `rename` of a new token file over it (one claim per stale token),
  and release unlinks only after reading our token. Accepted limit: release
  reads then unlinks, which only matters for a holder already past the stale
  bound.
  `read()` quarantines only under the record lock after re-validating.
  `write()` rejects data that does not survive a JSON round trip.
- Reads return `absent`, `ok` or `quarantined`. Invalid JSON, a wrong
  envelope, a data guard failure, a symlink or a non-file are moved aside to
  `<name>.quarantine.<ts>.<uuid>` and reported. A record not owned by the
  current user or readable by group or others is refused with an error and
  left in place (matches G1.1).
- All paths must stay inside the store root; traversal is refused.
- Orphaned temp files from a crash are ignored by reads and removed on the
  next write of that record.

## Acceptance criteria

1. Create then reopen in a fresh store instance returns the same data and
   generation.
2. A stale expected generation is refused and leaves the record unchanged.
3. N concurrent read-modify-write writers with retry lose no update.
4. A process killed between temp write and rename leaves the previous record
   intact and readable; the next write succeeds and removes the orphan.
5. A malformed record is quarantined and a later write recreates it.
6. Permissive, foreign-owned or out-of-root records are refused, not read.

## Playback questions

- Can a reader ever see a half-written record? (No: rename is atomic.)
- Can two writers both succeed from the same generation? (No: lock plus CAS.)
- Does a crash lose the last acknowledged write? (No: file and directory
  are fsynced before the write resolves.)

## Non-goals

Migration of existing G1.1 writers, multi-record transactions (G5.4 journal),
schema evolution (G1.7), public tools or CLI commands.
