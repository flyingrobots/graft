# G2.6 - Race-safe traversal per supported platform

Issue: flyingrobots/graft#116. Contract: "Cross-platform path-safety floor" in
`SURFACE_graft-managed-workspace-store.md`. Fills the `BeneathRootOpener` seam
left by G2.5 (`src/operations/opened-resource.ts`); the lexical floor is G2.3.

## Hill

A read through an opened root either opens an object that lies beneath that
root, is a regular file, and is on the root's file system, or it is refused.
A component that changes while traversal runs can make the read fail; it
cannot make the read escape. Where a platform cannot give that guarantee, the
read is refused. There is no best-effort path read.

## Decisions

- New secondary adapter `src/adapters/beneath-root-opener.ts` (host `fs` stays out of operations). Node has no `openat`, so
  each platform builds its own anchored open from what the kernel offers.
- Linux: walk one component at a time. Each directory is opened as
  `/proc/self/fd/<held-dir-fd>/<name>` with `O_NOFOLLOW | O_DIRECTORY`, so the
  kernel resolves one name against a held directory and refuses a symlink at
  that step. The final file is opened with `O_NOFOLLOW | O_NONBLOCK | O_NOCTTY`.
  If `/proc/self/fd` is unusable the platform is unsupported and every read is
  refused. Bind mounts share a `st_dev` with their parent, so mount crossing is
  also checked against `/proc/self/mountinfo` and the opened object's resolved
  location.
- macOS: one `open` of `<root>/<relative>` with `O_NOFOLLOW_ANY`, which makes
  the kernel refuse a symlink at any component. The root is held by file
  descriptor and its identity (device and inode) is re-checked against the root
  path before and after the open, so a replaced or moved root is refused. The
  identity check alone cannot see a root renamed away and restored during the
  open, so the opened file's kernel-reported location (`F_GETPATH`, read through
  a short `perl` helper that inherits the descriptors) must also lie beneath the
  held root descriptor's location; otherwise `PATH_OUTSIDE_ROOT`. If the helper
  cannot run the read is refused.
  Mount crossing is refused by comparing `st_dev` with the root's (macOS has no
  bind mounts).
- Every other platform (including Windows, which needs junction and reparse
  handling) uses `refusingBeneathRootOpener`: `TRAVERSAL_UNSUPPORTED`.
- After open, `fstat` the descriptor: only a regular file is read. FIFOs,
  sockets, devices and directories are refused with `SPECIAL_FILE`. `O_NONBLOCK`
  keeps the open of a FIFO from blocking before that check.
- Reads are bounded (`maxBytes`, default 64 MiB): oversize is refused before
  the bytes are read, and the read never takes more than the bound.
- Policy is deny-only for symlinks, magic links and special files. Mount
  crossing defaults to deny; `allow` is accepted and only skips the mount check.
- Refusal messages and codes never carry the host path.

## Acceptance criteria

- Positive: nested file read; empty file; relative names with unusual but valid
  characters.
- Denial: symlink as final component, as intermediate directory, pointing
  outside the root and pointing inside the root; FIFO (without blocking);
  directory as the target; oversize file; missing file; mount crossing where
  the platform lets a test create one.
- Race: while reads run concurrently, a directory component and a file are
  repeatedly swapped with a symlink to an outside secret. No read ever returns
  the secret; each outcome is the inside content or a refusal.
- Restart: after closing a root and opening a new one on the same path, the new
  opener works and the old one refuses.
- Unsupported platform: a platform with no implementation refuses every read.
- The root being replaced or moved after it was opened is refused (macOS
  identity check; Linux is anchored to the held descriptor and keeps reading
  the original directory, which the test asserts as not escaping).

## Playback questions

- Can a component swapped for a symlink during traversal make a read return
  bytes from outside the root? No, on either platform.
- Does a read ever fall back to `fs.readFile(path)`? No.
- What is not covered? Linux mount crossing beneath a mount created after the
  `mountinfo` snapshot is caught only by the post-open location check, and
  Windows is refused.

## Non-goals

Windows junction and reparse handling (refused instead). Creating the root
handle from a grant (G2.1/G2.2 own authorization). `openat2` via a native
addon.
