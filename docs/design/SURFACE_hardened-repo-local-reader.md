---
title: "Hardened repo-local reader"
legend: "SURFACE"
cycle: "G9.1"
source_backlog: "flyingrobots/graft#172"
---

# Hardened repo-local reader

Source: roadmap slice G9.1 in
`SURFACE_graft-managed-workspace-store-roadmap.md` and the "Repo-local WARP
Safety" section of `SURFACE_graft-managed-workspace-store.md`. It builds on
G9.2 (`SURFACE_ambient-git-neutralization.md`), which left these to G9.1:
hostile data inside the store, object and traversal bounds, and the window
between the preflight and the Git command.

## Hill

Graft reads a repo-local history store through one module,
`src/git/repo-local-reader.ts`. It treats every byte of the store as hostile:
the store layout, refs, object sizes, tree entry names and tree depth. A read
returns data only when the store looked the same after the read as it did
before it.

## Acceptance criteria

- The G9.2 preflight (`assertNeutralRepoLocalStore`) walks the whole store and
  refuses it when any of these holds:
  - any entry below the store is a symlink, including `HEAD`, `index`,
    `packed-refs`, `logs`, `objects/pack`, `objects/info/commit-graph`,
    `objects/info/commit-graphs`, loose refs and loose objects;
  - any entry is neither a regular file nor a directory (a FIFO, socket or
    device would block or redirect Git's read);
  - any regular file has more than one hard link (another path could
    rewrite it);
  - the store has more entries, deeper nesting or a larger file than the
    walk bounds allow.
- `withStableRepoLocalStore` runs a group of read-only Git commands. The
  caller names a trusted root: the Graft-managed directory (for example
  `<repo>/.graft`), not the repository root. The root itself must be a real
  directory, not a symlink; its ancestors are trusted and not checked. Every
  path component from below that root down to the store must be a real
  directory.
  It fingerprints those components and the store (kind, device, inode, link
  count, size, mtime and ctime of every entry) in the preflight and again
  after the commands. It runs Git only once the clock is more than one second
  past the newest timestamp the preflight saw. Any difference refuses
  the result with `RepoLocalStoreChangedError`, so data Git read through a
  path planted and removed during the run never reaches the caller.
- The reader validates what Git reports:
  - refs: at most `maxRefs`, each name under `refs/`, each value a full
    hexadecimal object ID;
  - objects: the ID is a full hexadecimal object ID, the type is the expected
    one, and the size Git reports is within `maxBytes` before the content is
    read; the read itself is bounded by the output limit;
  - trees: every entry name is one safe path component (not empty, `.`,
    `..` or `.git` in any case, with no `/`, `\`, NUL or control character),
    every mode is one Git writes, and a walk stops at `maxDepth` and
    `maxEntries`.
- Each hostile input is planted for real in a temporary store. Where Git
  itself would act on it, a calibration run shows the effect without the
  reader.

## Decisions

- **The structural walk lives in the G9.2 preflight.** `runInRepoLocalStore`
  is the one entry point, so every caller, read or write, gets the walk. The
  fixed G9.2 list of symlink checks becomes a special case of "no symlink
  anywhere".
- **Refuse, don't resolve.** A symlink or special file inside a store has no
  legitimate use in a Graft-owned history store. Resolving and checking the
  target would reopen the race this slice closes.
- **Detect the window, not lock it.** Git offers no way to pin a directory
  tree for the length of a command, and the filesystem offers no portable
  one. The reader instead compares fingerprints around the read. Creating,
  removing or renaming an entry changes its directory's mtime and ctime, and
  ctime cannot be set from user space, so a swap that is undone before the
  second walk is still seen. The cost is two walks per read group.
- **Parents up to a trusted root.** Swapping a parent directory (for example
  `.graft`) for a symlink to another store and back leaves the store's own
  entries untouched, so the store walk alone misses it. Every component below
  the caller's trusted root is fingerprinted too; the rename back changes the
  restored directory's ctime. The root itself is fingerprinted as well (real
  path, device, inode, mtime and ctime), because swapping the root for a
  symlink and back changes only the root's own ctime. The cost is that any
  entry created or removed directly in the root during a read fails that read
  as changed; it fails safe and the caller retries. That is why callers pass
  `<repo>/.graft` rather than the repository root, where ordinary edits happen.
  Opening the store once and running Git against a
  directory handle was rejected: macOS has no portable `/proc/self/fd` path
  that Git can use as `--git-dir`.
- **Hard links are refused.** A file with a second link can be rewritten
  through a path outside the store without touching the store's directories.
- **Wait out timestamp granularity (racy-Git).** On a filesystem that stamps
  to the second, a change in the same second as the preflight can carry the
  same timestamp. Before running Git, the stable read waits until the wall
  clock is more than one second past the newest timestamp it saw, so any later
  change gets a newer one. Stores untouched for a second do not wait. A
  timestamp more than one second ahead of the clock is refused rather than
  waited for, so a planted future mtime cannot stall a read. No single sleep
  exceeds two seconds, and the wait is refused once the requested sleeps
  reach 2.5 seconds in total, so a clock that stops advancing cannot hang it.
  The limit is checked before each sleep, so the worst-case real wait is just
  under 4.5 seconds: requested sleeps can total just under 2.5 seconds
  and still pass the check, and one more sleep of up to two seconds follows.
  Filesystems coarser than one second (FAT's two-second mtime) are not
  supported. The alternative, refusing when sub-second stamps cannot be shown,
  was rejected because it cannot tell a coarse filesystem from a store whose
  stamps happen to fall on whole seconds.
- **The stable-read runner is read-only by convention.** Nothing stops a
  caller passing a writing command to the runner `withStableRepoLocalStore`
  hands out; such a read then fails the fingerprint comparison. Exposing a
  writer API, with store ownership, is deferred to G9.5.
- **Writes keep the pre-check only.** A write changes the store by design, so
  a fingerprint comparison cannot tell it from tampering. Writers are G9.5 and
  later, which add store ownership.
- **Size before content.** `cat-file -s` reports the inflated size from the
  object header before any content is inflated. A header that lies about the
  size still hits the output bound, which reports `outputExceeded`.
- **Defaults** (callers may tighten them): 200 000 store entries, depth 32,
  2 GiB per file, 10 000 refs, 16 MiB per object, tree depth 64 and 100 000
  tree entries per walk.
- **Refusal codes.** `RepoLocalReadRefusedError` carries a stable `code`
  (`invalid-object-id`, `wrong-type`, `too-large`, `output-exceeded` and
  others) so callers and tests tell the layers apart without parsing text.
- **Tree names beyond the exact `.git`.** The name check also folds case,
  drops characters HFS+ ignores and trailing dots and spaces NTFS drops, and
  refuses `git~1`, following Git's own `verify_path` concerns. It cuts the
  name at the first `:` first, because NTFS reads `.git::$INDEX_ALLOCATION`
  as `.git`.
- **Understated object headers.** An object whose header claims a smaller
  size than its content passes the header check; the output bound then
  refuses it with `output-exceeded`.
- **No manifest schema here.** No repo-local manifest format exists yet;
  G9.5 defines it and G9.6 validates its claims. This slice gives them the
  bounded object read they parse from.

## Playback questions

- Can a symlinked `packed-refs`, `HEAD`, `index`, `logs`, `objects/pack` or
  commit-graph make Git read a file outside the store? It should not: the
  preflight refuses the store.
- Can a FIFO in the store hang a read? The preflight refuses it before Git
  runs, and every run still has a timeout.
- Can a symlink planted after the preflight and removed before the result
  leak data, inside the store or in a parent below the trusted root? The
  fingerprint comparison refuses the result.
- Can a tree entry name escape the checkout root or name `.git`? The tree
  reader refuses it.

## Restart and concurrency

The reader keeps no state, so restart does not apply. Concurrency is the
store changing during a read, covered by the fingerprint comparison. Two
concurrent readers share nothing.

## Non-goals

- G9.2 guard-rail follow-ups (flyingrobots/graft#348).
- Manifest schemas and claim validation (G9.5, G9.6).
- Wiring production callers through the reader (G9.5, G9.6).
- Binary-safe blob reads; the reader returns text, which is what manifests
  and history records are.
