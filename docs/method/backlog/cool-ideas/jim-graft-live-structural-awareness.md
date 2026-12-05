---
title: "Jim and Graft live structural awareness"
feature: structural-history
kind: leaf
legend: CORE
lane: cool-ideas
effort: L
requirements:
  - "RFC 0001 structural history on Echo, with published bases (not shipped)"
acceptance_criteria:
  - "The link between a Jim receipt and a Graft observation is by content digest"
  - "Neither application reads the other's storage"
---

# Jim and Graft live structural awareness

Link Jim's edit receipts to Graft observations: Graft observes the document bytes a Jim edit produced and records an extraction bound to that content digest, so the editor can show live, evidence-backed structure without a shared WAL, process or internals.

Source: review A of [RFC 0001](../../../rfc/0001-structural-history-on-echo.md), section 8 (non-normative). This idea is not on the migration's critical path.
