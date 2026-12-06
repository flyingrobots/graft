---
title: "G11.3 Page provenance"
---

# G11.3 Page provenance

Source: roadmap slice G11.3 in
[SURFACE_graft-managed-workspace-store-roadmap.md](./SURFACE_graft-managed-workspace-store-roadmap.md),
issue flyingrobots/graft#189. Builds on the G11.2 converter
([SURFACE_g11-2-pdf-text-converter.md](./SURFACE_g11-2-pdf-text-converter.md)).
Legend: SURFACE

## Hill

A converted PDF yields a page map that says which characters came from which
page, how much of the document produced text, and how far the reading order can
be trusted, with warnings. The map is derived from the converter's own page
separators, never from anything inside the page text.

## Interface

`src/adapters/pdf-page-provenance.ts` exports `projectPageProvenance(result)`,
a pure function over a G11.2 `PdfTextResult`, and `parsePageProvenance(value)`,
a strict validator for a stored or received projection.

- A `converted` result with a page count that matches its text, a text hash that
  matches its text and a coverage that matches the pages gives `outcome:
  "projected"`. Any disagreement gives `outcome: "refused"`, `code:
  "INCONSISTENT_CONVERSION"`; nothing is repaired.
- Any other conversion outcome gives `outcome: "not_converted"` with only the
  upstream outcome name. It carries no text, stderr or guarantees.
- A projected record has fresh named fields only:
  `kind: "page-provenance"`, `schemaVersion: 1`, `convertedFormat: "text"`,
  `pageCount`, `textCoverage`, `layoutConfidence`, `warnings`, `pages`, `markedText`,
  `artifactSha256`, and the converter `{ name, version, sha256 }`.
- `pages[i]` is `{ page, start, end, characters, hasText }`. `page` is 1-based.
  `start` and `end` are UTF-16 offsets into the converter's text (end exclusive,
  form feed excluded), so a range maps to a page by offsets alone.
- `markedText` is the text with a `[graft:page N]` line before every page. It is
  a reading aid. The offset map is the authority: page text that contains a
  marker-shaped line adds the warning `marker-lookalike-in-text` and lowers
  confidence, and consumers must not parse markers.

## Layout confidence

Computed from the text only, deterministically:

- `none`: no page has text.
- `low`: any page without text, replaced invalid UTF-8, a marker-shaped line in
  the text, or fragmentary text (mean non-empty line under 15 characters, which
  is what columns, tables and scattered labels look like). Fragmentary text
  adds `reading-order-may-be-inaccurate`.
- `high`: otherwise.

`high` states that no known problem was detected, not that the order was
verified. Warnings keep the converter's own warnings, in order, then ours.

## Acceptance criteria

- Pages map to offsets that slice the original text back to each page.
- Page markers appear once per page, in order, and `markedText` minus markers is
  the text.
- Coverage, `none`/`partial`/`full`, and confidence follow the rules above.
- A page count, hash or coverage that disagrees with the text is refused.
- Marker-shaped page text cannot add or move a page in the map.
- Non-converted outcomes project to `not_converted` without payload.
- Output is a fresh projection: mutating the input or a returned record after the
  call changes nothing; getters and inherited input fields are not trusted.
- The validator rejects unknown, inherited and mistyped fields and offsets that
  do not tile the text.

## Non-goals

- Artifact envelope and cache (G11.4, G11.5), public tools (G11.6), retention.
- OCR, Markdown, true layout analysis, links, attachments.

## Playback questions

- Can text inside a page change the page map?
- Can an inconsistent conversion yield a map?
- Does `high` ever claim verified reading order?
