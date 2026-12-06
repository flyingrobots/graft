---
title: "G8.6 replacement detection"
legend: SURFACE
cycle: SURFACE_g8-6-replacement-detection
---

# G8.6 replacement detection

Issue: flyingrobots/graft#168. Builds on the G1.5 incarnation records
(`src/mcp/incarnation-records.ts`) and the G4.2 incarnation cache, which already
refuses durable attachment unless the record is `confirmed`. Normative text:
"Incarnation and replacement detection" in
[SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md).

## Hill

Given a workspace's recorded incarnation and what a caller observes at that
location now, Graft produces an honest confirmed / suspect / replaced / unknown
posture, persists it, and blocks durable cache/history attachment on anything
short of `confirmed`. A same-path replacement never inherits old state by
accident.

## Decisions

- New module `src/mcp/replacement-detection.ts`: a pure classifier
  (`classifyIncarnationEvidence`) and `createReplacementDetector({ root })`
  with `detect` and `canAttachDurableState`.
- Observed evidence is `{ canonicalRoot, gitCommonDir?, repositoryFingerprint? }`,
  the same shape the record stores. It crosses a trust boundary: it is read once
  through own data-property descriptors into a fresh plain object, unknown
  fields, accessors, inherited fields, non-plain prototypes and non-string
  values are refused (TypeError). The caller's object is never re-read and never
  serialized.
- Classification (recorded vs observed):
  - both fingerprints present and different: `replaced` (the one strong signal);
  - observed evidence absent, or either side lacks a fingerprint: `unknown`;
  - fingerprints equal but `canonicalRoot` or `gitCommonDir` conflict: `suspect`;
  - everything comparable equal and fingerprints equal: `confirmed`.
  Matching sanitized remotes or any other weak signal never confirms.
- Detection never raises trust. The persisted posture is the more cautious of
  recorded and observed (confirmed < unknown < suspect < replaced). The one
  upgrade is `unknown` to `confirmed` on a full positive match (unknown means
  "not yet validated"). `suspect` and `replaced` leave only through explicit
  reset, acceptance or relink (G8.7/G8.8). `replaced` is final.
- Posture is persisted with `transition`, fenced on the read generation. A lost
  race re-reads and recomputes (bounded retries), so concurrent detectors
  converge on one posture and a stale writer cannot downgrade a newer one.
- Fail closed: an absent or quarantined record yields `unknown` with durable
  attachment blocked and nothing written. The record read must match its key.
- Detection does not mint a successor incarnation or quarantine old caches
  (G8.7) and does not relink (G8.8). A `replaced` result carries the spec's
  `WORKSPACE_REPLACED` reason and `previousIncarnationId`; `observedIncarnationId`
  is minted by G8.7 when it creates the successor.
- `suspect` allows authorized ephemeral current-state operations; the detector
  only reports `durableAttachment: "blocked"` and leaves that policy to callers.

## Acceptance criteria

1. Each of the four postures is produced by the stated evidence and only by it.
2. Only `confirmed` allows durable attachment; the other three block it.
3. Detection never upgrades `suspect`/`replaced`; `replaced` stays final.
4. Posture survives restart (a fresh detector over the same root).
5. Concurrent detectors converge; a stale writer never lowers caution.
6. Observed evidence with unknown, inherited, accessor or non-string fields is
   refused and the record is untouched.
7. A quarantined or absent record blocks attachment and writes nothing.

## Playback questions

- Can a same-path replacement ever attach old cache? No: it is `replaced`, and
  the cache refuses any non-confirmed incarnation.
- Does missing evidence ever read as confirmed? No: it is `unknown`.

## Non-goals

Successor creation, quarantine of old state, relink plans, CLI/MCP surfaces,
and obtaining observed evidence from the filesystem (callers supply it).
