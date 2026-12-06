// ---------------------------------------------------------------------------
// Page provenance for converted PDF text (G11.3): a page map, page markers,
// coverage, layout confidence and warnings. The page map comes from the
// converter's own form-feed page separators and is validated against the
// conversion's page count, text hash and coverage. Nothing inside page text can
// add, move or rename a page. See docs/design/SURFACE_g11-3-page-provenance.md.
// ---------------------------------------------------------------------------

import * as crypto from "node:crypto";
import type { PdfTextResult, TextCoverage } from "./pdf-text-converter.js";

export type LayoutConfidence = "none" | "low" | "high";

export interface PageEntry {
  /** 1-based page number. */
  readonly page: number;
  /** UTF-16 offset into the converter text where the page starts. */
  readonly start: number;
  /** UTF-16 offset where the page ends (exclusive, form feed excluded). */
  readonly end: number;
  readonly characters: number;
  readonly hasText: boolean;
}

export type PageProvenance =
  | {
      readonly kind: "page-provenance";
      readonly schemaVersion: 1;
      readonly outcome: "projected";
      readonly convertedFormat: "text";
      readonly pageCount: number;
      readonly textCoverage: TextCoverage;
      readonly layoutConfidence: LayoutConfidence;
      readonly warnings: readonly string[];
      readonly pages: readonly PageEntry[];
      /** Reading aid only; the offset map in `pages` is the authority. */
      readonly markedText: string;
      readonly artifactSha256: string;
      readonly converter: { readonly name: "pdftotext"; readonly version: string; readonly sha256: string | null };
    }
  | {
      readonly kind: "page-provenance";
      readonly schemaVersion: 1;
      readonly outcome: "not_converted";
      readonly conversion: NotConverted;
    }
  | {
      readonly kind: "page-provenance";
      readonly schemaVersion: 1;
      readonly outcome: "refused";
      readonly code: "INCONSISTENT_CONVERSION";
    };

type NotConverted = "refused" | "limit_exceeded" | "failed" | "unavailable";

const NOT_CONVERTED: readonly string[] = ["refused", "limit_exceeded", "failed", "unavailable"];
const COVERAGES: readonly string[] = ["full", "partial", "none"];
const CONFIDENCES: readonly string[] = ["none", "low", "high"];
const MARKER_LINE = /^\[graft:page \d+\]$/m;
/** A mean non-empty line shorter than this reads like columns, tables or scattered labels. */
const FRAGMENT_MEAN_LINE = 15;
const SHA256 = /^[0-9a-f]{64}$/;

const REFUSED: PageProvenance = {
  kind: "page-provenance",
  schemaVersion: 1,
  outcome: "refused",
  code: "INCONSISTENT_CONVERSION",
};

function refused(): PageProvenance {
  return { ...REFUSED };
}

/** Own data properties of a plain object, each read once; null for anything else. */
function plainData(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) return null;
    out[key] = descriptor.value;
  }
  return out;
}

/** Fields of the caller's object read once each, own properties only (getters allowed, read once). */
function snapshotInput(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) continue;
    out[key] = (value as Record<string, unknown>)[key];
  }
  return out;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const length = value.length;
  const out: string[] = [];
  for (let i = 0; i < length; i += 1) {
    const item: unknown = value[i];
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

function coverageOf(hasText: readonly boolean[]): TextCoverage {
  const withText = hasText.filter(Boolean).length;
  if (withText === 0) return "none";
  return withText === hasText.length ? "full" : "partial";
}

/** Projects a G11.2 conversion into page provenance. Pure; the result shares nothing with the input. */
export function projectPageProvenance(result: PdfTextResult): PageProvenance {
  const head = snapshotInput(result, ["outcome"]);
  const outcome = head?.["outcome"];
  if (typeof outcome !== "string") return refused();
  if (NOT_CONVERTED.includes(outcome)) {
    return { kind: "page-provenance", schemaVersion: 1, outcome: "not_converted", conversion: outcome as NotConverted };
  }
  if (outcome !== "converted") return refused();

  const input = snapshotInput(result, [
    "convertedFormat", "text", "pages", "textCoverage", "warnings", "artifactSha256", "converter",
  ]);
  if (input === null) return refused();
  const text = input["text"];
  const declaredPages = input["pages"];
  const declaredCoverage = input["textCoverage"];
  const sha = input["artifactSha256"];
  const converterIn = snapshotInput(input["converter"], ["name", "version", "sha256"]);
  const converterWarnings = stringArray(input["warnings"]);
  if (
    input["convertedFormat"] !== "text" || typeof text !== "string" || typeof declaredPages !== "number" ||
    typeof declaredCoverage !== "string" || !COVERAGES.includes(declaredCoverage) ||
    typeof sha !== "string" || converterIn === null || converterWarnings === null
  ) return refused();
  const name = converterIn["name"];
  const version = converterIn["version"];
  const exeSha = converterIn["sha256"];
  if (name !== "pdftotext" || typeof version !== "string" || !(exeSha === null || typeof exeSha === "string")) {
    return refused();
  }

  if (crypto.createHash("sha256").update(text, "utf-8").digest("hex") !== sha) return refused();
  if (text !== "" && !text.endsWith("\f")) return refused();
  const pageTexts = text === "" ? [] : text.split("\f").slice(0, -1);
  if (pageTexts.length !== declaredPages) return refused();

  const pages: PageEntry[] = [];
  let start = 0;
  for (const [i, pageText] of pageTexts.entries()) {
    const end = start + pageText.length;
    pages.push({ page: i + 1, start, end, characters: pageText.length, hasText: pageText.trim() !== "" });
    start = end + 1;
  }
  const coverage = coverageOf(pages.map((p) => p.hasText));
  if (coverage !== declaredCoverage) return refused();

  const warnings = [...converterWarnings];
  const lookalike = pageTexts.some((p) => MARKER_LINE.test(p));
  if (lookalike) warnings.push("marker-lookalike-in-text");
  const lines = pageTexts.flatMap((p) => p.split("\n")).map((l) => l.trim()).filter((l) => l !== "");
  const fragmentary = lines.length > 0 && lines.reduce((sum, l) => sum + l.length, 0) / lines.length < FRAGMENT_MEAN_LINE;
  if (fragmentary) warnings.push("reading-order-may-be-inaccurate");

  let layoutConfidence: LayoutConfidence = "high";
  if (coverage === "none") layoutConfidence = "none";
  else if (coverage === "partial" || lookalike || fragmentary || converterWarnings.includes("invalid-utf8-replaced")) {
    layoutConfidence = "low";
  }

  const markedText = pageTexts
    .map((p, i) => `[graft:page ${String(i + 1)}]\n${p}${p !== "" && !p.endsWith("\n") ? "\n" : ""}`)
    .join("");

  return {
    kind: "page-provenance",
    schemaVersion: 1,
    outcome: "projected",
    convertedFormat: "text",
    pageCount: pages.length,
    textCoverage: coverage,
    layoutConfidence,
    warnings,
    pages,
    markedText,
    artifactSha256: sha,
    converter: { name: "pdftotext", version, sha256: exeSha },
  };
}

function exactKeys(data: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(data);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

function parsePage(value: unknown, index: number): PageEntry | null {
  const d = plainData(value);
  if (d === null || !exactKeys(d, ["page", "start", "end", "characters", "hasText"])) return null;
  const { page, start, end, characters, hasText } = d;
  if (
    page !== index + 1 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
    typeof hasText !== "boolean" || typeof start !== "number" || typeof end !== "number" ||
    start < 0 || end < start || characters !== end - start
  ) return null;
  return { page: index + 1, start, end, characters: end - start, hasText };
}

/**
 * Validates a stored or received projection once and returns a fresh copy, or
 * null. Unknown, inherited, accessor and mistyped fields fail, and offsets must
 * tile the pages exactly as the projection builds them.
 */
export function parsePageProvenance(value: unknown): PageProvenance | null {
  const d = plainData(value);
  if (d === null || d["kind"] !== "page-provenance" || d["schemaVersion"] !== 1) return null;
  const outcome = d["outcome"];
  if (outcome === "refused") {
    if (!exactKeys(d, ["kind", "schemaVersion", "outcome", "code"]) || d["code"] !== "INCONSISTENT_CONVERSION") return null;
    return refused();
  }
  if (outcome === "not_converted") {
    const conversion = d["conversion"];
    if (!exactKeys(d, ["kind", "schemaVersion", "outcome", "conversion"])) return null;
    if (typeof conversion !== "string" || !NOT_CONVERTED.includes(conversion)) return null;
    return { kind: "page-provenance", schemaVersion: 1, outcome, conversion: conversion as NotConverted };
  }
  if (outcome !== "projected") return null;
  if (!exactKeys(d, [
    "kind", "schemaVersion", "outcome", "convertedFormat", "pageCount", "textCoverage", "layoutConfidence",
    "warnings", "pages", "markedText", "artifactSha256", "converter",
  ])) return null;
  const { pageCount, textCoverage, layoutConfidence, markedText, artifactSha256 } = d;
  const warnings = stringArray(d["warnings"]);
  const rawPages = d["pages"];
  const conv = plainData(d["converter"]);
  if (
    d["convertedFormat"] !== "text" || typeof pageCount !== "number" || typeof textCoverage !== "string" ||
    !COVERAGES.includes(textCoverage) || typeof layoutConfidence !== "string" || !CONFIDENCES.includes(layoutConfidence) ||
    typeof markedText !== "string" || typeof artifactSha256 !== "string" || !SHA256.test(artifactSha256) ||
    warnings === null || !Array.isArray(rawPages) || conv === null ||
    !exactKeys(conv, ["name", "version", "sha256"]) || conv["name"] !== "pdftotext" ||
    typeof conv["version"] !== "string" ||
    !(conv["sha256"] === null || (typeof conv["sha256"] === "string" && SHA256.test(conv["sha256"])))
  ) return null;
  if (rawPages.length !== pageCount) return null;
  const pages: PageEntry[] = [];
  let expectedStart = 0;
  for (let i = 0; i < pageCount; i += 1) {
    const entry = parsePage(rawPages[i], i);
    if (entry === null || entry.start !== expectedStart) return null;
    pages.push(entry);
    expectedStart = entry.end + 1;
  }
  if (coverageOf(pages.map((p) => p.hasText)) !== textCoverage) return null;
  if ((layoutConfidence === "none") !== (textCoverage === "none")) return null;
  if (layoutConfidence === "high" && textCoverage !== "full") return null;
  return {
    kind: "page-provenance",
    schemaVersion: 1,
    outcome: "projected",
    convertedFormat: "text",
    pageCount,
    textCoverage: textCoverage as TextCoverage,
    layoutConfidence: layoutConfidence as LayoutConfidence,
    warnings,
    pages,
    markedText,
    artifactSha256,
    converter: { name: "pdftotext", version: conv["version"], sha256: conv["sha256"] },
  };
}
