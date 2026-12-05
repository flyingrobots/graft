---
title: "Structural blame with causal explanations"
feature: structural-history
kind: leaf
legend: CORE
lane: cool-ideas
effort: M
requirements:
  - "RFC 0001 structural history on Echo, with published bases (not shipped)"
acceptance_criteria:
  - "Blame distinguishes a source change from an observation-profile change"
  - "Each explanation cites the bases and observations it rests on"
---

# Structural blame with causal explanations

Extend structural blame to explain which commit introduced a dependency, when a public function became private, which change removed the last reference to a symbol, which observation established a signature change, and whether a difference came from a source edit or a change of parser semantics.

Source: review A of [RFC 0001](../../../rfc/0001-structural-history-on-echo.md), section 8 (non-normative). This idea is not on the migration's critical path.
