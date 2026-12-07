---
title: "G1.8 diagnostics"
legend: SURFACE
cycle: SURFACE_g1-8-diagnostics
---

# G1.8 diagnostics

Issue: flyingrobots/graft#110. Roadmap:
[SURFACE_graft-managed-workspace-store-roadmap.md](SURFACE_graft-managed-workspace-store-roadmap.md)
(G1.8). Builds on the G1.3 record store, G1.4 workspace registry and G1.7
migration scaffold.

## Hill

A trusted local operator can ask `graft doctor store` whether the managed
store under the Graft root is intact, and gets a bounded, redacted answer
without the command creating, locking, moving or quarantining anything.

## Already shipped (not redone here)

`graft daemon status` (read-only daemon snapshot, with protocol failure
reporting) and `graft protocol-version` exist and are covered by
`test/unit/cli/main.test.ts`. This slice only lists `protocol-version` in
help and adds the storage check.

## Decisions

- New module `src/mcp/store-diagnostics.ts`: `inspectManagedStore(store)`
  over `RecordStore`. Every read uses `{ quarantine: false }`, so a corrupt
  record is reported, never moved. A record that is absent but has a
  quarantined sibling reads as `quarantined`, because losing it would weaken
  the guarantee it carries.
- Records checked: `store/version.json`, `store/migration-journal.json`,
  `store/identity.json`, and every ID-named `workspaces/<id>/metadata.json`.
  Each reads as `absent`, `ok`, `malformed`, `quarantined` or `unreadable`
  (an I/O or ownership/permission refusal; the message is never echoed).
  Workspace records must match their key.
- Findings are a closed set of codes plus an optional workspace id that has
  been validated against the workspace-id pattern. The report is a fresh
  projection of named fields: no record data, paths, display names or error
  text cross into it.
- Overall status: `uninitialized` (nothing present; healthy), `healthy`,
  `attention` (migration pending/interrupted, older major, quarantined or
  malformed workspace records), `unsafe` (newer or malformed marker,
  malformed/quarantined/unreadable version, journal or identity record).
  Exit code is 0 for `uninitialized` and `healthy`, 1 otherwise.
- CLI: `graft doctor store [--json]`, handled before git-version and repo
  checks. Root is `GRAFT_ROOT_PATH` or `~/.graft` (`graftRootPath`).
- A marker newer than this build's major is reported, not opened.

## Acceptance criteria

1. An empty or missing root reports `uninitialized` and creates nothing.
2. A migrated, populated store reports `healthy` with the workspace count.
3. A malformed or quarantined version marker, journal or identity record
   reports `unsafe`; a newer major reports `unsafe`.
4. A pending (`begun`/`rolling-back`) journal or older major reports
   `attention`.
5. A malformed workspace record or one whose id mismatches its key, and a
   workspace record with a quarantined sibling, are reported by id and
   code as `attention`.
6. Inspection never changes any file under the root (byte-for-byte).
7. The report holds only the named fields; hostile record contents
   (unknown, inherited, `__proto__` keys) do not appear in it.
8. The CLI prints the report (text or `--json`) and sets the exit code.

## Non-goals

Repair, quarantine or rollback commands, cache and history integrity
checks, daemon-side diagnostics, a repo `doctor` change.
