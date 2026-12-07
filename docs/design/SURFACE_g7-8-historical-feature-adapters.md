---
title: "G7.8 historical feature adapters"
legend: SURFACE
cycle: SURFACE_g7-8-historical-feature-adapters
---

# G7.8 historical feature adapters

Issue: flyingrobots/graft#162. Contract: [SURFACE_graft-managed-workspace-store.md](SURFACE_graft-managed-workspace-store.md)
("Query rules and completeness"). Builds on G7.1 selection, G7.2 to G7.4
coverage, G7.5 gate, [G7.7 evidence](SURFACE_g7-7-paused-unavailable-receipts.md).

## Hill

The history-backed tools (`graft_dead_symbols`, `graft_churn`, `graft_log`,
`graft_blame`) answer through binding selection and completeness rules. A
docs-only binding cannot yield a repository-wide dead-symbol claim; a paused
binding is answered with frozen evidence; ambiguous bindings are refused, never
merged.

## Decisions

- New module `src/mcp/history-feature-adapter.ts`:
  `guardHistoryFeature(source, feature)` returns `unmanaged`, `proceed`
  (with the G7.7 `HistoryEvidence`) or `refused` (a tool body).
- Feature mapping: dead-symbols -> `dead-symbol`, churn -> `structural-churn`,
  log -> `file-history`, blame -> `symbol-history`.
- The guard uses one `createHistoryEvidenceBuilder` build per call, so the
  binding that is assessed is the binding reported. `proceed` requires
  `outcome: "assessed"` and `satisfied`. Anything else refuses with
  `error` = the evidence code, or `INSUFFICIENT_HISTORY_COVERAGE` when assessed
  but unsatisfied, plus `feature` and `historyEvidence`. A refused call never
  runs the underlying reader.
- The source (`ToolContext.getHistoryFeatureSource?`) is read once and copied
  as plain string identifiers plus a plain-data scope; the caller's object is
  never re-read. Invalid sources throw.
- When no source is provided the tool keeps its legacy repo-local behavior and
  carries no `historyEvidence`. The runtime composition of the managed record
  store into the tool server context does not exist yet; it is reported as a
  missing dependency, not faked here.
- Outputs gain an optional `historyEvidence` projection. Output schemas for the
  four tools accept the original body or a refusal body, strictly.
- Tool path arguments do not narrow the requested scope (scope comes from the
  source); path-narrowed claims are a non-goal.

## Acceptance criteria

1. Docs-only binding: dead-symbols is refused with `INSUFFICIENT_HISTORY_COVERAGE`; the reader does not run.
2. Whole-workspace continuous binding: dead-symbols answers with evidence.
3. Paused binding: answers with `freshness: "frozen"` evidence.
4. Ambiguous, unavailable, corrupt, none: refused with the code; reader not run.
5. Without a source: legacy output, no `historyEvidence`.
6. Outputs contain only protected fields; a getter or inherited field on the source is refused; schema-valid.

## Non-goals

Runtime wiring of the record store into the server context, path-narrowed
scopes, `graft_since` and other tools.
