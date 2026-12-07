# G3.1 - Object-only safe_read

Issue: flyingrobots/graft#121. Builds on G2.5 (`FileObjectHandle`,
`OpenedResourceTable`), G2.10 (`ReceiptIssuer.forObject`) and the G3.2
single-observation pattern. Contract: `SURFACE_graft-managed-workspace-store.md`.

## Hill

A holder of an authorized file object can `safe_read` it. The read is bounded,
refuses special files, registers no workspace, writes nothing to the host, and
the receipt names only the file-object scope that authorized it.

## Decisions

- Operation layer, `src/operations/file-object-safe-read.ts`:
  `safeReadFileObject(handle, options)` observes the object exactly once, then
  applies the existing `safeRead` policy to that observation. The basis
  (`sha256` and byte count) comes from the same bytes the projection used and is
  null unless content or an outline was delivered.
- An object has no name. Policy runs against the fixed label `file-object`, so
  name-based policy (graftignore, banned names, extension-driven outlines)
  cannot apply; size, binary and encoding policy still do. The grant, not a
  name, authorizes the object. A caller cannot supply a policy path.
- The output is a fresh closed projection: `read` carries only
  `projection`, `reason`, `content`, `outline`, `jumpTable`,
  `estimatedBytesAvoided`, `next`, `actual`, `thresholds`, `sessionDepth`. It has
  no `path`. Nested values are deep copies, never the policy's own objects.
- Refusals from the reader (`SPECIAL_FILE`, `TOO_LARGE`, ...) become
  `projection: "refused"` with the code as `reason`. Unknown errors propagate.
- Production reader, `src/adapters/file-object-reader.ts`:
  `createFileObjectReader(fileHandle, { maxBytes })` over a descriptor the host
  already opened. It fstats the descriptor (not a pathname), refuses
  non-regular files before reading, bounds both the stat size and the bytes
  actually read, and reads from offset 0 so repeated reads agree.
- Daemon layer, `src/daemon/file-object-safe-read.ts`: authenticates, resolves
  the object id only for that grant's holder (a root id, foreign id, released id
  or unknown id is `not-granted`), issues the object-only receipt with
  `forObject`, reads, then re-authenticates and re-resolves after the await
  before returning anything. A grant revoked, expired, or an object released
  during the read discloses no result, including refusals.
- Request fields are read once into locals; the credential, object id and
  operation id must be strings.
- No cache write, no registration, no storage beyond the receipt's
  `registry: none`, `cache: memory`.

## Acceptance criteria

- Positive: a granted object returns content with a basis equal to the digest of
  its bytes; two objects in one session read independently; no `.graft` is
  created beside either.
- Denial: an unauthorized sibling object, a root id, a foreign id, a released id
  and an unknown id yield no read and no receipt.
- Special files and over-bound files are refused with receipt-safe codes and no
  digest or size of withheld bytes.
- Coherence: the object is read once per call; basis equals the digest of the
  returned bytes.
- Concurrency: release or revocation during the read discloses nothing (seam:
  a reader that releases before resolving).
- Restart: after release and reopen, the old id refuses and the new reads.
- Receipt carries file-object scope only; no host path, no workspace.
- Output shape is closed: unknown, inherited and non-string-ID fields rejected.

## Non-goals

Opened-root and workspace-routed reads (G3.2, G3.3), promotion (G3.4),
`read_range`, outlines of named files, caching, MCP tool wiring.
