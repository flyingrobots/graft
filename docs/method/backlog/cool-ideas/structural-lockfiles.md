---
title: "Structural lockfiles"
feature: structural-history
kind: leaf
legend: CORE
lane: cool-ideas
effort: L
requirements:
  - "RFC 0001 structural history on Echo, with published bases (not shipped)"
acceptance_criteria:
  - "Invariants are evaluated only against published bases"
  - "Each violation cites the relations that cause it"
---

# Structural lockfiles

Let a project declare architectural invariants (forbidden dependencies between layers, required implementations, no dependency cycles) and have Graft evaluate them against a published basis, producing an evidence-bearing report. A later version could declare them in Wesley and admit structural transitions in Ambyte.

Source: review A of [RFC 0001](../../../rfc/0001-structural-history-on-echo.md), section 8 (non-normative). This idea is not on the migration's critical path.
