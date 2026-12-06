// ---------------------------------------------------------------------------
// PDF-to-text converter: runs poppler's `pdftotext` on untrusted PDF bytes
// through a ConverterSandbox and reports bounded plain text (never Markdown)
// with the converter's identity.
// ---------------------------------------------------------------------------

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  ConverterLimits,
  ConverterRunResult,
  ConverterSandbox,
  SandboxGuarantees,
} from "../ports/converter-sandbox.js";

export interface ConverterIdentity {
  readonly name: "pdftotext";
  /** Version reported by `pdftotext -v`, or "unknown" when it cannot be read. */
  readonly version: string;
}

export type TextCoverage = "full" | "partial" | "none";

export type PdfTextResult =
  | {
      readonly outcome: "converted";
      readonly convertedFormat: "text";
      readonly text: string;
      readonly pages: number;
      readonly textCoverage: TextCoverage;
      readonly warnings: readonly string[];
      /** SHA-256 of the UTF-8 text. */
      readonly artifactSha256: string;
      readonly converter: ConverterIdentity;
      readonly guarantees: SandboxGuarantees;
    }
  | Exclude<ConverterRunResult, { outcome: "completed" }>
  | { readonly outcome: "unavailable"; readonly converter: "pdftotext" };

export interface PdfTextConverter {
  convert(input: Uint8Array, limits: ConverterLimits): Promise<PdfTextResult>;
}

export interface PdfTextConverterOptions {
  readonly sandbox: ConverterSandbox;
  /** Absolute path of a native `pdftotext`, or null when none was found. */
  readonly executable: string | null;
}

/** Homebrew locations (Apple silicon, Intel). PATH is never searched. */
export const PDFTOTEXT_CANDIDATES: readonly string[] = [
  "/opt/homebrew/bin/pdftotext",
  "/usr/local/bin/pdftotext",
];

/** First candidate that is an absolute, executable regular file, resolved to its real path. */
export async function findPdftotext(
  candidates: readonly string[] = PDFTOTEXT_CANDIDATES,
): Promise<string | null> {
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      const real = await fs.realpath(candidate);
      const stat = await fs.stat(real);
      if (!stat.isFile()) continue;
      await fs.access(real, fs.constants.X_OK);
      return real;
    } catch {
      // Missing or not executable: try the next candidate.
    }
  }
  return null;
}

const VERSION_LIMITS: ConverterLimits = {
  timeoutMs: 5_000,
  maxOutputBytes: 4096,
  maxStderrBytes: 4096,
  maxMemoryBytes: 128 * 1024 * 1024,
};

// The version probe needs some input; an empty header passes the screen.
const PROBE_INPUT = new TextEncoder().encode("%PDF-1.4\n");

function pageStats(text: string): { pages: number; withoutText: number } {
  // pdftotext ends every page with a form feed.
  const pages = text.split("\f").slice(0, -1);
  return { pages: pages.length, withoutText: pages.filter((p) => p.trim() === "").length };
}

class SandboxedPdfTextConverter implements PdfTextConverter {
  private version: Promise<string> | null = null;

  constructor(private readonly options: PdfTextConverterOptions) {}

  async convert(input: Uint8Array, limits: ConverterLimits): Promise<PdfTextResult> {
    const executable = this.options.executable;
    if (executable === null) return { outcome: "unavailable", converter: "pdftotext" };

    const result = await this.options.sandbox.run({
      executable,
      args: ["-enc", "UTF-8", "-", "-"],
      sourceFormat: "pdf",
      input,
      limits,
    });
    if (result.outcome !== "completed") return result;

    const warnings: string[] = [];
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
    } catch {
      text = new TextDecoder("utf-8").decode(result.stdout);
      warnings.push("invalid-utf8-replaced");
    }
    // Replacement characters are 3 bytes each, so decoding can grow the text
    // past the cap the sandbox enforced on the raw bytes.
    if (Buffer.byteLength(text, "utf8") > limits.maxOutputBytes) {
      return { outcome: "limit_exceeded", limit: "output", stderr: result.stderr, guarantees: result.guarantees };
    }
    const { pages, withoutText } = pageStats(text);
    let textCoverage: TextCoverage = "full";
    if (pages === 0 || withoutText === pages) textCoverage = "none";
    else if (withoutText > 0) {
      textCoverage = "partial";
      warnings.unshift(`pages-without-text: ${String(withoutText)} of ${String(pages)}`);
    }

    return {
      outcome: "converted",
      convertedFormat: "text",
      text,
      pages,
      textCoverage,
      warnings,
      artifactSha256: crypto.createHash("sha256").update(text, "utf-8").digest("hex"),
      converter: { name: "pdftotext", version: await this.probeVersion(executable) },
      guarantees: result.guarantees,
    };
  }

  private probeVersion(executable: string): Promise<string> {
    this.version ??= this.options.sandbox
      .run({ executable, args: ["-v"], sourceFormat: "pdf", input: PROBE_INPUT, limits: VERSION_LIMITS })
      .then((r) => {
        if (r.outcome !== "completed") return "unknown";
        const match = /pdftotext version (\S+)/.exec(r.stderr);
        return match?.[1] ?? "unknown";
      })
      .catch(() => "unknown");
    return this.version;
  }
}

export function createPdfTextConverter(options: PdfTextConverterOptions): PdfTextConverter {
  return new SandboxedPdfTextConverter(options);
}
