---
title: "G7.7 paused and unavailable receipts"
legend: SURFACE
cycle: SURFACE_g7-7-paused-unavailable-receipts
---

# G7.7 paused and unavailable receipts

Issue: flyingrobots/graft#161. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("History lifecycle and availability", "Query rules and completeness"). Builds on
G7.1 selection, G7.2 spatial completeness, G7.3 temporal coverage,
[G7.4 feature coverage](SURFACE_g7-4-feature-coverage.md), G6.8 pause/resume,
[G6.9 availability](SURFACE_g6-9-availability-corruption-posture.md) and the
[G2.10 receipt envelope](SURFACE_g2-10-base-receipt-envelope.md).

## Hill

A historical answer carries one evidence record that names the selected
binding, its frozen watermark, the gaps and the coverage, and never implies the
answer is fresh. A paused binding is readable and visibly frozen; an
unavailable, corrupt, ambiguous or absent binding yields a refusal record with
its code and no watermark.

## Decisions

- New module `src/mcp/history-evidence-receipt.ts`:
  `createHistoryEvidenceBuilder(selector).build(request)` returns a
  `HistoryEvidence` (`kind: "history-evidence"`, `schemaVersion: 1`). It is the
  history section a G2.10 receipt carries; wiring into tools is G7.8.
- The request is the G7.4 feature request. It is copied once as plain data
  (own data properties only, bounded depth and size, accessors, symbols and
  non-plain objects refused) and only the copy is used. Inherited known fields
  are refused.
- One selection per build. The selector is wrapped so the binding that G7.4
  assessed is the binding the record reports; there is no second read that a
  concurrent pause could split from the first.
- A selected record is checked against its key: its workspace ID must equal the
  request's, and an explicit binding ID must equal the record's. A mismatch
  fails closed as `unavailable` / `HISTORY_CORRUPT`.
- `outcome: "assessed"` carries `historyBindingId`, `trackingScopeId`, `rule`,
  `lifecycle`, optional `pauseReason`, `watermark`, projected `coverage`,
  `gaps`, `scopeCompleteness`, `temporalCompleteness`, `satisfied`,
  `shortfalls`, `feature`.
- `freshness` is `"frozen"` for a paused binding and `"unverified"` otherwise.
  There is no `"current"` value: a watermark says what was observed, not that
  nothing has happened since.
- `gaps` maps stored continuity: `continuous` -> `none`, `gapped` -> `present`,
  `unknown` -> `unknown`. The binding stores no gap list, so none is invented.
- `ambiguous` lists the visible candidates and merges nothing; `unavailable`
  carries `HISTORY_UNAVAILABLE` or `HISTORY_CORRUPT`; `none` carries
  `WORKSPACE_TRACKING_REQUIRED`. None of these carry a watermark or coverage.
- A spatially insufficient assessment also carries `INSUFFICIENT_SCOPE`.
  Surfacing `INSUFFICIENT_HISTORY_COVERAGE` as an error stays G7.5.
- Quarantine fails closed in G7.1; nothing here weakens it.

## Acceptance criteria

1. A paused binding reports `freshness: "frozen"`, its pause reason, its
   frozen watermark, binding ID and coverage; an active one reports
   `unverified`, never frozen-less "current".
2. A docs-only binding asked for dead-symbol is not satisfied and carries
   `INSUFFICIENT_SCOPE`.
3. Unavailable, corrupt and quarantined bindings yield refusals with the right
   code and no watermark, coverage or binding ID.
4. Ambiguous bindings list candidates and are not merged.
5. A record under the wrong key fails closed.
6. Unknown, inherited and non-string request fields are refused; evidence
   contains only protected fields; a getter on the request is refused.
7. Stable across restart; a pause racing a build yields a record that is
   consistent with exactly one binding state.

## Non-goals

Tool adapters (G7.8), rename boundaries (G7.6), error surfacing (G7.5),
receipt persistence.
