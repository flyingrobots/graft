# G3.2 - Opened-root safe_read

Issue: flyingrobots/graft#122. Builds on G2.5 (`OpenedRoot`, #116 sibling
abstraction) and G2.6 (race-safe `BeneathRootOpener`), G2.10 receipts and G2.7
resolutions. Contract: `SURFACE_graft-managed-workspace-store.md`.

## Hill

A holder of an authorized opened root can `safe_read` a root-relative path.
Policy, projection and the reported basis all describe one observation of the
bytes, the receipt names only the opened-root scope that authorized it, and no
`.graft` state is created in the target.

## Decisions

- Operation layer, `src/operations/opened-root-safe-read.ts`:
  `safeReadOpenedRoot(root, path, options)` observes the path exactly once
  through the root (`observeFile`), then applies the existing `safeRead` policy
  to that observation. The returned basis (`sha256` of the observed bytes and
  byte count) is computed from the same bytes the content or outline came from,
  so a file rewritten mid-read cannot yield content and a basis from different
  versions.
- The result `path` is the root-relative path. Policy matches the relative
  path. No host path appears in a result.
- Opener refusals (`OpenedResourceRefusal`: traversal outside, symlink,
  special file, too large, mount crossing, not found, unsupported platform)
  become `projection: "refused"` with the refusal code as `reason`; `NOT_FOUND`
  is `projection: "error"`. Unknown errors propagate, never masked as refusal.
- Daemon layer, `src/daemon/opened-root-safe-read.ts`: authenticates the
  credential, resolves the root id only for that grant's holder, issues the G2.10
  receipt from the G2.7 resolution (`forResolution`), then reads. A foreign,
  released, object-id or unknown root id yields no read and no receipt.
- No cache write, no workspace registration, no storage (receipt says
  `workspace: null`). Observation promotion is G3.4.
- Output shape is a closed discriminated union; unknown fields are rejected by
  the tests.

## Acceptance criteria

- Positive: nested file under a granted root returns content with a basis
  matching the bytes; two roots in one session read independently; the target
  receives no `.graft` directory.
- Denial: unauthorized sibling root id (another grant's, or never opened) is
  refused with no receipt; traversal spellings are refused before opening;
  symlink and special file are refused with receipt-safe codes.
- Coherence: bytes changing between policy and projection cannot happen
  (the opener is called once per read); basis equals digest of returned bytes.
- Concurrency: concurrent reads through one root, with a writer swapping the
  file, each return a basis that matches exactly one of the written versions.
- Restart: after releasing the root and opening a new one on the same
  directory, the old id refuses and the new one reads.
- Receipts carry opened-root scope only: no host path, no workspace.

## Non-goals

Workspace-routed reads (G3.3), promotion (G3.4), `read_range`, outlines
beyond what `safeRead` already projects, caching, MCP tool wiring.
