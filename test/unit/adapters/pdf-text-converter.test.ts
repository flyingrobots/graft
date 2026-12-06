import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createDarwinConverterSandbox } from "../../../src/adapters/darwin-converter-sandbox.js";
import {
  createPdfTextConverter,
  findPdftotext,
  type PdfTextResult,
} from "../../../src/adapters/pdf-text-converter.js";
import type {
  ConverterLimits,
  ConverterRunRequest,
  ConverterRunResult,
  ConverterSandbox,
  SandboxGuarantees,
} from "../../../src/ports/converter-sandbox.js";

const LIMITS: ConverterLimits = {
  timeoutMs: 20_000,
  maxOutputBytes: 1024 * 1024,
  maxStderrBytes: 4096,
  maxMemoryBytes: 512 * 1024 * 1024,
};

const GUARANTEES = { network: "denied-by-kernel-sandbox" } as unknown as SandboxGuarantees;
const ENCODER = new TextEncoder();

/** Builds a valid PDF with one Helvetica text line per page; "" means a page without text. */
function textPdf(pages: readonly string[]): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${String(4 + i * 2)} 0 R`).join(" ")}] /Count ${String(pages.length)} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [i, text] of pages.entries()) {
    const stream = text === "" ? "" : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(5 + i * 2)} 0 R >>`,
      `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    );
  }
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(out.length);
    out += `${String(i + 1)} 0 obj\n${body}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return ENCODER.encode(out);
}

/** A scripted sandbox: answers the version probe and the conversion. */
function fakeSandbox(conversion: ConverterRunResult, version = "pdftotext version 26.12.0\n"): {
  sandbox: ConverterSandbox;
  requests: ConverterRunRequest[];
} {
  const requests: ConverterRunRequest[] = [];
  return {
    requests,
    sandbox: {
      run(request) {
        requests.push(request);
        if (request.args.includes("-v")) {
          return Promise.resolve({
            outcome: "completed",
            stdout: new Uint8Array(),
            stderr: version,
            stderrTruncated: false,
            guarantees: GUARANTEES,
          });
        }
        return Promise.resolve(conversion);
      },
    },
  };
}

function completed(stdout: Uint8Array | string): ConverterRunResult {
  return {
    outcome: "completed",
    stdout: typeof stdout === "string" ? ENCODER.encode(stdout) : stdout,
    stderr: "",
    stderrTruncated: false,
    guarantees: GUARANTEES,
  };
}

function converted(result: PdfTextResult): Extract<PdfTextResult, { outcome: "converted" }> {
  if (result.outcome !== "converted") throw new Error(`expected converted, got ${JSON.stringify(result)}`);
  return result;
}

describe("adapters: pdf text converter result shaping", () => {
  it("reports text with page count, converter identity and the text hash, never Markdown", async () => {
    const { sandbox, requests } = fakeSandbox(completed("Hello page one\n\fSecond page\n\f"));
    const converter = createPdfTextConverter({ sandbox, executable: "/opt/pdftotext" });
    const result = converted(await converter.convert(textPdf(["x"]), LIMITS));

    expect(result.convertedFormat).toBe("text");
    expect(result.text).toBe("Hello page one\n\fSecond page\n\f");
    expect(result.pages).toBe(2);
    expect(result.textCoverage).toBe("full");
    expect(result.warnings).toEqual([]);
    expect(result.converter).toEqual({ name: "pdftotext", version: "26.12.0" });
    expect(result.artifactSha256).toBe(
      crypto.createHash("sha256").update("Hello page one\n\fSecond page\n\f").digest("hex"),
    );
    expect(result.guarantees).toBe(GUARANTEES);
    // The conversion request sends the document on stdin, text to stdout, as PDF.
    const conversion = requests.find((r) => !r.args.includes("-v"));
    expect(conversion?.sourceFormat).toBe("pdf");
    expect(conversion?.executable).toBe("/opt/pdftotext");
    expect(conversion?.args.slice(-2)).toEqual(["-", "-"]);
    expect(conversion?.limits).toEqual(LIMITS);
  });

  it("reports partial coverage and a warning when a page has no text", async () => {
    const { sandbox } = fakeSandbox(completed("Words\n\f\fMore\n\f"));
    const result = converted(await createPdfTextConverter({ sandbox, executable: "/x" }).convert(textPdf(["a"]), LIMITS));
    expect(result.pages).toBe(3);
    expect(result.textCoverage).toBe("partial");
    expect(result.warnings).toEqual(["pages-without-text: 1 of 3"]);
  });

  it("reports no coverage when no page has text", async () => {
    const { sandbox } = fakeSandbox(completed("\f \n\f"));
    const result = converted(await createPdfTextConverter({ sandbox, executable: "/x" }).convert(textPdf(["a"]), LIMITS));
    expect(result.pages).toBe(2);
    expect(result.textCoverage).toBe("none");
  });

  it("replaces invalid UTF-8 and reports it", async () => {
    const { sandbox } = fakeSandbox(completed(new Uint8Array([0x41, 0xff, 0x42, 0x0c])));
    const result = converted(await createPdfTextConverter({ sandbox, executable: "/x" }).convert(textPdf(["a"]), LIMITS));
    expect(result.text).toBe("A�B\f");
    expect(result.warnings).toContain("invalid-utf8-replaced");
  });

  it("ends as an output limit breach when replacement decoding grows the text past the cap", async () => {
    const stdout = new Uint8Array([0x41, 0xff, 0x42, 0x0c]);
    const { sandbox } = fakeSandbox(completed(stdout));
    const result = await createPdfTextConverter({ sandbox, executable: "/x" }).convert(
      textPdf(["a"]),
      { ...LIMITS, maxOutputBytes: 4 },
    );
    expect(result).toEqual({ outcome: "limit_exceeded", limit: "output", stderr: "", guarantees: GUARANTEES });
    expect(result).not.toHaveProperty("text");

    // Valid output that exactly fills the cap is still converted.
    const { sandbox: exact } = fakeSandbox(completed("AB\n\f"));
    const fits = converted(
      await createPdfTextConverter({ sandbox: exact, executable: "/x" }).convert(textPdf(["a"]), {
        ...LIMITS,
        maxOutputBytes: 4,
      }),
    );
    expect(fits.text).toBe("AB\n\f");
  });

  it("passes refusals, limit breaches and failures through without text", async () => {
    const outcomes: ConverterRunResult[] = [
      { outcome: "refused", reason: "active_content", details: ["/JavaScript"] },
      { outcome: "limit_exceeded", limit: "output", stderr: "", guarantees: GUARANTEES },
      { outcome: "failed", exitCode: 1, signal: null, stderr: "Syntax Error", guarantees: GUARANTEES },
    ];
    for (const outcome of outcomes) {
      const { sandbox } = fakeSandbox(outcome);
      const result = await createPdfTextConverter({ sandbox, executable: "/x" }).convert(textPdf(["a"]), LIMITS);
      expect(result).toEqual(outcome);
      expect(result).not.toHaveProperty("text");
    }
  });

  it("is unavailable when no converter executable is configured", async () => {
    const { sandbox, requests } = fakeSandbox(completed(""));
    const result = await createPdfTextConverter({ sandbox, executable: null }).convert(textPdf(["a"]), LIMITS);
    expect(result).toEqual({ outcome: "unavailable", converter: "pdftotext" });
    expect(requests).toEqual([]);
  });

  it("reports an unknown version rather than omitting identity when the probe fails", async () => {
    const { sandbox } = fakeSandbox(completed("text\f"), "garbage");
    const result = converted(await createPdfTextConverter({ sandbox, executable: "/x" }).convert(textPdf(["a"]), LIMITS));
    expect(result.converter).toEqual({ name: "pdftotext", version: "unknown" });
  });
});

describe("adapters: pdftotext discovery", () => {
  it("finds only absolute candidate paths that are executable, never via PATH", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-pdftotext-")));
    try {
      const missing = path.join(dir, "missing");
      const notExec = path.join(dir, "plain");
      const good = path.join(dir, "good");
      fs.writeFileSync(notExec, "");
      fs.writeFileSync(good, "");
      fs.chmodSync(good, 0o755);
      expect(await findPdftotext([missing, notExec, good])).toBe(good);
      expect(await findPdftotext([missing, notExec])).toBeNull();
      expect(await findPdftotext(["pdftotext"])).toBeNull();
      // A relative path that does resolve from the working directory is still rejected.
      expect(await findPdftotext([path.relative(process.cwd(), good)])).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const realPdftotext = process.platform === "darwin" ? await findPdftotext() : null;

describe.runIf(realPdftotext !== null)("adapters: pdftotext in the darwin converter sandbox", () => {
  let root = "";
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-pdftotext-run-")));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function converter() {
    return createPdfTextConverter({
      sandbox: createDarwinConverterSandbox({ scratchRoot: root }),
      executable: realPdftotext,
    });
  }

  it("converts each page's text and reports a real converter version", async () => {
    const result = converted(await converter().convert(textPdf(["Hello page one", "", "Third page"]), LIMITS));
    const pageTexts = result.text.split("\f").slice(0, -1).map((p) => p.trim());
    expect(pageTexts).toEqual(["Hello page one", "", "Third page"]);
    expect(result.pages).toBe(3);
    expect(result.textCoverage).toBe("partial");
    expect(result.convertedFormat).toBe("text");
    expect(result.converter.name).toBe("pdftotext");
    expect(result.converter.version).toMatch(/^\d+\.\d+/);
  });

  it("ends output beyond the cap as an output limit breach, not truncated text", async () => {
    const pages = Array.from({ length: 50 }, (_, i) => `Page ${String(i)} with some words on it`);
    const result = await converter().convert(textPdf(pages), { ...LIMITS, maxOutputBytes: 64 });
    expect(result.outcome).toBe("limit_exceeded");
    expect(result).toMatchObject({ limit: "output" });
  });

  it("fails a malformed PDF with the converter's diagnostics", async () => {
    const result = await converter().convert(ENCODER.encode("%PDF-1.4\nnot really a pdf\n"), LIMITS);
    expect(result.outcome).toBe("failed");
    expect(result).toHaveProperty("stderr");
    expect((result as { stderr: string }).stderr.length).toBeGreaterThan(0);
  });

  it("refuses an active-content PDF before conversion", async () => {
    const pdf = ENCODER.encode("%PDF-1.4\n1 0 obj << /OpenAction 2 0 R >> endobj\n%%EOF\n");
    const result = await converter().convert(pdf, LIMITS);
    expect(result).toMatchObject({ outcome: "refused", reason: "active_content" });
  });

  it("keeps concurrent conversions separate", async () => {
    const c = converter();
    const words = ["alpha", "bravo", "charlie", "delta"];
    const results = await Promise.all(words.map((w) => c.convert(textPdf([w]), LIMITS)));
    expect(results.map((r) => converted(r).text.trim())).toEqual(words);
  });
});
