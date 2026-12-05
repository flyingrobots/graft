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
  - the store has more entries, deeper nesting or a larger file than the
    walk bounds allow.
- `withStableRepoLocalStore` runs a group of read-only Git commands. It
  fingerprints the store (kind, device, inode, size, mtime and ctime of every
  entry) in the preflight and again after the commands. Any difference refuses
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
  refuses `git~1`, following Git's own `verify_path` concerns.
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
  leak data? The fingerprint comparison refuses the result.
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
