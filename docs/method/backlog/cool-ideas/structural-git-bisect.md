---
title: "Structural Git bisect"
feature: structural-history
kind: leaf
legend: CORE
lane: cool-ideas
effort: L
requirements:
  - "RFC 0001 structural history on Echo, with published bases (not shipped)"
acceptance_criteria:
  - "A predicate over a structural reading can be evaluated at any published basis"
  - "The result names the first basis where the predicate changed and the evidence for it"
  - "Bases with partial coverage are reported as such, never silently skipped"
---

# Structural Git bisect

Bisect a structural predicate (for example a symbol's reference count reaching zero, a dependency cycle appearing, or a module crossing an architectural boundary) across published bases without checking out and rebuilding the repository, and return the first offending basis with its structural evidence.

Source: review A of [RFC 0001](../../../rfc/0001-structural-history-on-echo.md), section 8 (non-normative). This idea is not on the migration's critical path.
