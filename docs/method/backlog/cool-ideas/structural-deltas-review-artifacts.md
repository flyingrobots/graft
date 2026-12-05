---
title: "Structural deltas as review artifacts"
feature: structural-history
kind: leaf
legend: CORE
lane: cool-ideas
effort: M
requirements:
  - "RFC 0001 structural history on Echo, with published bases (not shipped)"
acceptance_criteria:
  - "The report names both bases and the observation profile"
  - "Coverage is stated; counts from a partial basis are labelled partial"
---

# Structural deltas as review artifacts

Produce a structural diff for a pull request between its base and head bases: symbols added and removed, relations changed, new dependency cycles, new dead symbols, public API changes and observation coverage, as a CI artifact and agent review context.

Source: review A of [RFC 0001](../../../rfc/0001-structural-history-on-echo.md), section 8 (non-normative). This idea is not on the migration's critical path.
