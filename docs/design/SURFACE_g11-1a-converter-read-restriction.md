---
title: "G11.1a converter file-read restriction"
---

# G11.1a converter file-read restriction

Source: issue flyingrobots/graft#347, follow-up to the G11.1 packet
[SURFACE_g11-1-converter-sandbox.md](./SURFACE_g11-1-converter-sandbox.md).
Legend: SURFACE

## Hill

A sandboxed converter can read the contents of only its scratch directory, its
own install tree and a fixed system allowlist. A compromised converter cannot
read `~/.gitconfig` or any other user file and copy it into its output. The
`fileReads` guarantee label names the enforced restriction.

## Decisions

- The document arrives on standard input, so no input file path is readable.
- The macOS profile adds `(deny file-read-data)` and re-allows: the scratch
  directory, the install roots, and system paths a native binary needs to load
  (`/usr/lib`, `/System`, `/Library/Apple`, `/private/var/db/dyld`, `/dev/null`,
  `/dev/urandom`, `/dev/random`).
- Install roots: `ConverterRunRequest.installRoots` (absolute paths, optional).
  Default is the directory of the executable as given and as resolved.
- File metadata (stat, path traversal) stays allowed; only data reads and
  directory listing are denied. Existence of a path is therefore not hidden.
- `fileReads` becomes `"allowlist-only"`. The `unrestricted` value is removed
  from the type, so no run can report it.
- Invalid `installRoots` (relative, or `/`) refuse as `invalid_request`.
- A converter that needs an undeclared system file fails closed; widen the
  allowlist with evidence.

## Acceptance criteria

- A converter reading a file outside the allowlist (a stand-in for
  `~/.gitconfig`) fails and does not emit its contents.
- A converter can still read an allowed install-root file.
- The label reads `allowlist-only`.

## Non-goals

Network, exec, write controls; Linux (flyingrobots/graft#346); metadata hiding.

## Residual notes

- `(literal "/")` is readable because dyld needs it; top-level names leak.
- The converter executable file is always readable, even when `installRoots`
  excludes its directory.
- Homebrew install tree is the prefix (for example `/opt/homebrew`), because
  libraries live in sibling formula directories.
