---
title: "G11.2 PDF-to-text converter"
---

# G11.2 PDF-to-text converter

Source: roadmap slice G11.2 in
[SURFACE_graft-managed-workspace-store-roadmap.md](./SURFACE_graft-managed-workspace-store-roadmap.md),
issue flyingrobots/graft#188. Builds on the G11.1 sandbox
([SURFACE_g11-1-converter-sandbox.md](./SURFACE_g11-1-converter-sandbox.md)).
Legend: SURFACE

## Hill

Graft can turn untrusted PDF bytes into bounded plain text through the G11.1
converter sandbox, and every result names the converter that produced it and
reports the format as `text`, never Markdown.

## Converter choice

`pdftotext` from poppler. It is a native Mach-O binary (the sandbox allows
exec of the converter only, so scripts and shims are unusable), it reads the
document on standard input (`-`) and writes UTF-8 text to standard output
(`-enc UTF-8 - -`), and it separates pages with form feeds, which gives a page
count without a second tool. Calibrated on macOS: it runs to completion under
the G11.1 profile (no network, no fork, exec of itself only, no Mach lookups,
writes to scratch only).

It is not part of macOS. On CI, Homebrew is preinstalled on `macos-latest`
runners, so the darwin job runs `brew install poppler`. Locally the converter
is found at a fixed list of absolute paths (Homebrew on Apple silicon and
Intel); `PATH` is never searched. When none exists, conversion returns
`unavailable` instead of falling back to anything else.

Converter identity is `{ name: "pdftotext", version }`; the version is read
by running `pdftotext -v` inside the same sandbox. The executable's absolute
path is not reported.

## Interface

- `src/adapters/pdf-text-converter.ts`: `createPdfTextConverter({ sandbox,
  executable })`, `findPdftotext()`.
- `convert(input, limits)` returns a tagged union:
  - `converted`: `convertedFormat: "text"`, `text`, `pages`, `textCoverage`
    (`full`, `partial`, `none`), `warnings`, `artifactSha256` (of the text),
    `converter` identity and the sandbox `guarantees`.
  - `refused`, `limit_exceeded`, `failed`: passed through from the sandbox.
  - `unavailable`: no converter executable.

Text is bounded by the sandbox output cap: a converter that writes more is
killed and the result is `limit_exceeded` with `limit: "output"`. No partial
text is returned.

## Acceptance criteria

- A text PDF converts to its page text, with the page count, format `text` and
  converter identity including a version.
- A PDF with a page without text reports `partial` coverage and a warning; a
  PDF with no text reports `none`.
- Output beyond the cap ends as `limit_exceeded` (`output`), not truncated
  text.
- Active-content PDFs are refused before the converter runs.
- A malformed PDF is `failed`, with the converter's standard error.
- A missing converter is `unavailable`.
- Concurrent conversions return their own text.
- Invalid UTF-8 in the output is replaced and reported as a warning.

## Trust model

The current user and root are trusted: discovery defends against other users and
loose permissions, not a same-user attacker. The macOS `admin` group is trusted
for ancestor directories only, never for the binary itself, and a static
`executable` bypasses discovery's checks. A root-owned sticky directory such as
`/tmp` is a safe ancestor even when world-writable; a non-sticky world-writable
ancestor is refused.

## Non-goals

- Markdown conversion, layout analysis or OCR.
- Page provenance markers (G11.3), artifact envelopes (G11.4), caching
  (G11.5) and any public tool or CLI surface.
- Linux converters (the sandbox refuses Linux, #346); read restriction (#347).

## Playback questions

- Is any converter output ever labelled Markdown?
- Can a result omit the converter identity?
- Can the converter run outside the sandbox, or be found through `PATH`?
