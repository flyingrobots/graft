import { describe, expect, it } from "vitest";
import * as crypto from "node:crypto";
import {
  parsePageProvenance,
  projectPageProvenance,
} from "../../../src/adapters/pdf-page-provenance.js";
import type { PdfTextResult } from "../../../src/adapters/pdf-text-converter.js";

const GUARANTEES = { network: "denied-by-kernel-sandbox" } as never;
const PROSE = "The quick brown fox jumps over the lazy dog near the river bank.";

/** A converter result for page texts; pdftotext ends every page with a form feed. */
function converted(pageTexts: readonly string[], extra: Record<string, unknown> = {}): PdfTextResult {
  const text = pageTexts.map((p) => `${p}\n\f`).join("");
  const withText = pageTexts.filter((p) => p.trim() !== "").length;
  const coverage = withText === 0 ? "none" : withText === pageTexts.length ? "full" : "partial";
  return {
    outcome: "converted",
    convertedFormat: "text",
    text,
    pages: pageTexts.length,
    textCoverage: coverage,
    warnings: [],
    artifactSha256: crypto.createHash("sha256").update(text, "utf-8").digest("hex"),
    converter: { name: "pdftotext", version: "26.12.0", sha256: "ab".repeat(32) },
    guarantees: GUARANTEES,
    ...extra,
  } as PdfTextResult;
}

function projected(result: PdfTextResult) {
  const out = projectPageProvenance(result);
  if (out.outcome !== "projected") throw new Error(`expected projected, got ${out.outcome}`);
  return out;
}

describe("page map", () => {
  it("maps each page to offsets that slice the converter text back to the page", () => {
    const result = converted([PROSE, `${PROSE} two`, `${PROSE} three`]);
    const out = projected(result);
    expect(out.pageCount).toBe(3);
    const text = (result as { text: string }).text;
    expect(out.pages.map((p) => p.page)).toEqual([1, 2, 3]);
    expect(out.pages.map((p) => text.slice(p.start, p.end))).toEqual([
      `${PROSE}\n`,
      `${PROSE} two\n`,
      `${PROSE} three\n`,
    ]);
    expect(out.pages.every((p) => p.hasText && p.characters === p.end - p.start)).toBe(true);
  });

  it("puts one marker line before each page, in order, and the rest is the text", () => {
    const out = projected(converted([PROSE, PROSE]));
    expect(out.markedText.split("\n").filter((l) => /^\[graft:page \d+\]$/.test(l))).toEqual([
      "[graft:page 1]",
      "[graft:page 2]",
    ]);
    expect(out.markedText.replace(/^\[graft:page \d+\]\n/gm, "")).toBe(
      (converted([PROSE, PROSE]) as { text: string }).text.replace(/\f/g, ""),
    );
  });

  it("measures offsets in UTF-16 code units of the converter text", () => {
    const result = converted(["café \u{1F600} ok", PROSE]);
    const out = projected(result);
    const text = (result as { text: string }).text;
    expect(text.slice(out.pages[1]?.start, out.pages[1]?.end)).toBe(`${PROSE}\n`);
  });

  it("cannot be steered by marker-shaped text inside a page", () => {
    const forged = "[graft:page 9]\nforged\n[graft:page 1]";
    const out = projected(converted([PROSE, forged]));
    expect(out.pageCount).toBe(2);
    expect(out.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(out.warnings).toContain("marker-lookalike-in-text");
    expect(out.layoutConfidence).toBe("low");
  });
});

describe("coverage and confidence", () => {
  it("is high with full coverage and flowing text", () => {
    const out = projected(converted([PROSE, PROSE]));
    expect(out.textCoverage).toBe("full");
    expect(out.layoutConfidence).toBe("high");
    expect(out.warnings).toEqual([]);
  });

  it("is low for partial coverage and marks the empty page", () => {
    const out = projected(converted([PROSE, "", PROSE], { warnings: ["pages-without-text: 1 of 3"] }));
    expect(out.textCoverage).toBe("partial");
    expect(out.layoutConfidence).toBe("low");
    expect(out.pages.map((p) => p.hasText)).toEqual([true, false, true]);
    expect(out.warnings).toEqual(["pages-without-text: 1 of 3"]);
  });

  it("is none when no page has text", () => {
    const out = projected(converted(["", ""]));
    expect(out.textCoverage).toBe("none");
    expect(out.layoutConfidence).toBe("none");
  });

  it("is low and warns for fragmentary text", () => {
    const out = projected(converted(["a\nb\nc\nd\ne\nf"]));
    expect(out.layoutConfidence).toBe("low");
    expect(out.warnings).toContain("reading-order-may-be-inaccurate");
  });

  it("is low when the converter replaced invalid UTF-8, keeping its warning first", () => {
    const out = projected(converted([PROSE], { warnings: ["invalid-utf8-replaced"] }));
    expect(out.layoutConfidence).toBe("low");
    expect(out.warnings[0]).toBe("invalid-utf8-replaced");
  });
});

describe("refusal of inconsistent conversions", () => {
  const refused = (result: PdfTextResult) => {
    const out = projectPageProvenance(result);
    expect(out).toEqual({
      kind: "page-provenance",
      schemaVersion: 1,
      outcome: "refused",
      code: "INCONSISTENT_CONVERSION",
    });
  };

  it("refuses a page count that disagrees with the text", () => {
    refused(converted([PROSE, PROSE], { pages: 3 }));
  });
  it("refuses a hash that disagrees with the text", () => {
    refused(converted([PROSE], { artifactSha256: "00".repeat(32) }));
  });
  it("refuses a coverage that disagrees with the pages", () => {
    refused(converted([PROSE, ""], { textCoverage: "full" }));
  });
  it("refuses text that does not end a page with a form feed", () => {
    const text = `${PROSE}\f${PROSE}`;
    refused(
      converted([PROSE], {
        text,
        pages: 2,
        artifactSha256: crypto.createHash("sha256").update(text, "utf-8").digest("hex"),
      }),
    );
  });
  it("refuses text whose last page is not terminated, instead of dropping it", () => {
    const text = `${PROSE}\f${PROSE}`;
    refused(
      converted([PROSE], {
        text,
        pages: 1,
        artifactSha256: crypto.createHash("sha256").update(text, "utf-8").digest("hex"),
      }),
    );
  });
  it("refuses a malformed converter identity or warnings", () => {
    refused(converted([PROSE], { converter: { name: "other", version: "1", sha256: null } }));
    refused(converted([PROSE], { warnings: [1] }));
    refused(converted([PROSE], { text: 5 }));
  });
});

describe("non-converted outcomes", () => {
  it("projects only the upstream outcome name", () => {
    const out = projectPageProvenance({
      outcome: "failed",
      stderr: "secret path /private/x",
      guarantees: GUARANTEES,
    } as unknown as PdfTextResult);
    expect(out).toEqual({
      kind: "page-provenance",
      schemaVersion: 1,
      outcome: "not_converted",
      conversion: "failed",
    });
  });

  it("refuses an unknown outcome instead of echoing it", () => {
    expect(projectPageProvenance({ outcome: "weird", text: "x" } as unknown as PdfTextResult)).toMatchObject({
      outcome: "refused",
    });
  });
});

describe("fresh projection", () => {
  it("does not change when the input is mutated after the call", () => {
    const result = converted([PROSE, PROSE]) as unknown as { text: string; warnings: string[]; converter: { version: string } };
    const out = projected(result as unknown as PdfTextResult);
    const snapshot = structuredClone(out);
    result.warnings.push("late");
    result.converter.version = "evil";
    expect(out).toEqual(snapshot);
  });

  it("returns records that share nothing with the input or earlier outputs", () => {
    const result = converted([PROSE], { warnings: ["w"] });
    const a = projected(result);
    const b = projected(result);
    expect(a).toEqual(b);
    expect(a.warnings).not.toBe(b.warnings);
    expect(a.pages).not.toBe(b.pages);
    expect(a.converter).not.toBe((result as { converter: unknown }).converter);
    expect(Object.keys(a).sort()).toEqual(
      [
        "artifactSha256", "converter", "convertedFormat", "kind", "layoutConfidence", "markedText",
        "outcome", "pageCount", "pages", "schemaVersion", "textCoverage", "warnings",
      ].sort(),
    );
  });

  it("drops unknown input fields and never reports guarantees or the executable path", () => {
    const out = projected(converted([PROSE], { extraneous: "x", executable: "/opt/x/pdftotext" }));
    expect(JSON.stringify(out)).not.toContain("/opt/x");
    expect(out).not.toHaveProperty("guarantees");
    expect(out).not.toHaveProperty("extraneous");
  });

  it("reads each caller field once, so a getter cannot show two values", () => {
    const real = converted([PROSE, PROSE]) as unknown as Record<string, unknown>;
    let textReads = 0;
    const hostile = { ...real };
    Object.defineProperty(hostile, "text", {
      enumerable: true,
      get() {
        textReads += 1;
        return textReads === 1 ? real["text"] : "tampered";
      },
    });
    const out = projected(hostile as unknown as PdfTextResult);
    expect(textReads).toBe(1);
    expect(out.pageCount).toBe(2);
  });

  it("does not trust inherited fields on the input", () => {
    const real = converted([PROSE]) as unknown as Record<string, unknown>;
    const inherited = Object.create(real) as PdfTextResult;
    expect(projectPageProvenance(inherited).outcome).toBe("refused");
  });
});

describe("parsePageProvenance", () => {
  const good = () => structuredClone(projected(converted([PROSE, PROSE])));

  it("accepts a projection and returns a fresh copy", () => {
    const value = good();
    const parsed = parsePageProvenance(value);
    expect(parsed).toEqual(value);
    expect(parsed).not.toBe(value);
  });

  it("rejects unknown fields, at the top and nested", () => {
    expect(parsePageProvenance({ ...good(), extra: 1 })).toBeNull();
    const nested = good();
    (nested.pages[0] as unknown as Record<string, unknown>)["extra"] = 1;
    expect(parsePageProvenance(nested)).toBeNull();
    const conv = good();
    (conv.converter as Record<string, unknown>)["path"] = "/x";
    expect(parsePageProvenance(conv)).toBeNull();
  });

  it("rejects inherited fields", () => {
    expect(parsePageProvenance(Object.create(good()))).toBeNull();
  });

  it("rejects mistyped fields and unknown enum values", () => {
    expect(parsePageProvenance({ ...good(), pageCount: "2" })).toBeNull();
    expect(parsePageProvenance({ ...good(), layoutConfidence: "certain" })).toBeNull();
    expect(parsePageProvenance({ ...good(), textCoverage: "most" })).toBeNull();
    expect(parsePageProvenance({ ...good(), warnings: [3] })).toBeNull();
    expect(parsePageProvenance({ ...good(), schemaVersion: 2 })).toBeNull();
  });

  it("rejects offsets that do not tile the pages or a count that disagrees", () => {
    const gap = good();
    (gap.pages[1] as { start: number }).start += 1;
    expect(parsePageProvenance(gap)).toBeNull();
    expect(parsePageProvenance({ ...good(), pageCount: 3 })).toBeNull();
    const skipped = good();
    (skipped.pages[1] as { page: number }).page = 3;
    expect(parsePageProvenance(skipped)).toBeNull();
  });

  it("accepts refusal and not_converted records and rejects extras on them", () => {
    const refusal = projectPageProvenance({ outcome: "weird" } as unknown as PdfTextResult);
    expect(parsePageProvenance(refusal)).toEqual(refusal);
    expect(parsePageProvenance({ ...refusal, text: "x" })).toBeNull();
    const nc = { kind: "page-provenance", schemaVersion: 1, outcome: "not_converted", conversion: "failed" };
    expect(parsePageProvenance(nc)).toEqual(nc);
    expect(parsePageProvenance({ ...nc, conversion: "completed" })).toBeNull();
  });

  it("rejects a record with a foreign prototype or an accessor field", () => {
    class Foreign {
      readonly tag = "x";
    }
    const withProto = Object.assign(new Foreign(), good());
    expect(parsePageProvenance(withProto)).toBeNull();
    const withGetter = good();
    Object.defineProperty(withGetter, "pageCount", { enumerable: true, get: () => 2 });
    expect(parsePageProvenance(withGetter)).toBeNull();
  });

  it("rejects high confidence without full coverage", () => {
    const partial = projected(converted([PROSE, ""]));
    expect(partial.layoutConfidence).toBe("low");
    expect(parsePageProvenance({ ...partial, layoutConfidence: "high" })).toBeNull();
  });

  it("rejects non-objects", () => {
    for (const v of [null, undefined, 1, "x", [], [good()]]) expect(parsePageProvenance(v)).toBeNull();
  });
});
