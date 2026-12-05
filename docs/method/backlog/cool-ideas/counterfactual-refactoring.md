---
title: "Counterfactual refactoring"
feature: structural-history
kind: leaf
legend: CORE
lane: cool-ideas
effort: L
requirements:
  - "RFC 0001 structural history on Echo, with published bases (not shipped)"
acceptance_criteria:
  - "Counterfactual bases are isolated from observed history"
  - "Reports label modelled outcomes as modelled, not observed"
---

# Counterfactual refactoring

Build a speculative structural basis, never published as repository history, to evaluate 'what if we remove this module / move this function / merge these packages', reporting newly unreachable symbols, broken relationships, cycles and architectural violations.

Source: review A of [RFC 0001](../../../rfc/0001-structural-history-on-echo.md), section 8 (non-normative). This idea is not on the migration's critical path.
