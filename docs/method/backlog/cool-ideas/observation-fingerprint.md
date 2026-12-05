---
title: "Observation fingerprint"
feature: structural-history
kind: leaf
legend: CORE
lane: cool-ideas
effort: M
requirements:
  - "RFC 0001 structural history on Echo, with published bases (not shipped)"
acceptance_criteria:
  - "The fingerprint's inputs and encoding are specified and versioned"
  - "Two runs with equal fingerprints over equal inputs produce equal structural values"
---

# Observation fingerprint

Define a canonical, domain-separated fingerprint over everything needed to reproduce a structural observation: source tree, parser artifact, grammar, extraction configuration, resolver, structural schema and observation policy identities. Equal fingerprints and inputs should give demonstrably equivalent observations, enabling reproducible indexing, portable caches and detection of observation drift.

Source: review A of [RFC 0001](../../../rfc/0001-structural-history-on-echo.md), section 8 (non-normative). This idea is not on the migration's critical path.
