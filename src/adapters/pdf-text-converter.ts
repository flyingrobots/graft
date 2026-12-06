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
  /** SHA-256 of the executable file, or null when it cannot be read. */
  readonly sha256: string | null;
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
  readonly executable?: string | null;
  /** Re-resolves the executable at each conversion (e.g. after a Homebrew upgrade). Wins over `executable`. */
  readonly locate?: () => Promise<string | null>;
}

interface KnownIdentity {
  readonly version: string;
  readonly sha256: string | null;
}

/** Homebrew locations (Apple silicon, Intel). PATH is never searched. */
export const PDFTOTEXT_CANDIDATES: readonly string[] = [
  "/opt/homebrew/bin/pdftotext",
  "/usr/local/bin/pdftotext",
];

export type PdftotextDiscovery =
  | { readonly outcome: "found"; readonly executable: string }
  | { readonly outcome: "unsafe"; readonly path: string; readonly reason: "unsafe_owner" | "unsafe_mode" }
  | { readonly outcome: "missing" };

export interface DiscoveryOptions {
  /** The user whose ownership is trusted besides root; defaults to the current user. */
  readonly uid?: number;
}

/**
 * First candidate that is an absolute, executable regular file, resolved to its
 * real path. A resolved target not owned by root or the trusted user, or that
 * the group or others can write, is refused with a typed reason rather than skipped
 * silently; a later safe candidate still wins.
 */
export async function discoverPdftotext(
  candidates: readonly string[] = PDFTOTEXT_CANDIDATES,
  options: DiscoveryOptions = {},
): Promise<PdftotextDiscovery> {
  const uid = options.uid ?? process.getuid?.() ?? 0;
  let unsafe: PdftotextDiscovery | null = null;
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      const real = await fs.realpath(candidate);
      const stat = await fs.stat(real);
      if (!stat.isFile()) continue;
      await fs.access(real, fs.constants.X_OK);
      if (stat.uid !== 0 && stat.uid !== uid) {
        unsafe ??= { outcome: "unsafe", path: real, reason: "unsafe_owner" };
        continue;
      }
      if ((stat.mode & 0o022) !== 0) {
        unsafe ??= { outcome: "unsafe", path: real, reason: "unsafe_mode" };
        continue;
      }
      return { outcome: "found", executable: real };
    } catch {
      // Missing or not executable: try the next candidate.
    }
  }
  return unsafe ?? { outcome: "missing" };
}

export async function findPdftotext(
  candidates: readonly string[] = PDFTOTEXT_CANDIDATES,
  options: DiscoveryOptions = {},
): Promise<string | null> {
  const found = await discoverPdftotext(candidates, options);
  return found.outcome === "found" ? found.executable : null;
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
  /** Successful identities by resolved path; failures are never cached. */
  private readonly known = new Map<string, KnownIdentity>();

  constructor(private readonly options: PdfTextConverterOptions) {}

  async convert(input: Uint8Array, limits: ConverterLimits): Promise<PdfTextResult> {
    const executable = this.options.locate ? await this.options.locate() : (this.options.executable ?? null);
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
      converter: { name: "pdftotext", ...(await this.identify(executable)) },
      guarantees: result.guarantees,
    };
  }

  private async identify(executable: string): Promise<KnownIdentity> {
    const cached = this.known.get(executable);
    if (cached) return cached;
    const sha256 = await hashFile(executable);
    const version = await this.probeVersion(executable);
    const identity = { version: version ?? "unknown", sha256 };
    // A failed probe or unreadable file is retried at the next conversion.
    if (version !== null && sha256 !== null) this.known.set(executable, identity);
    return identity;
  }

  private async probeVersion(executable: string): Promise<string | null> {
    try {
      const r = await this.options.sandbox.run({
        executable,
        args: ["-v"],
        sourceFormat: "pdf",
        input: PROBE_INPUT,
        limits: VERSION_LIMITS,
      });
      if (r.outcome !== "completed") return null;
      return /pdftotext version (\S+)/.exec(r.stderr)?.[1] ?? null;
    } catch {
      return null;
    }
  }
}

async function hashFile(file: string): Promise<string | null> {
  try {
    return crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex");
  } catch {
    return null;
  }
}

export function createPdfTextConverter(options: PdfTextConverterOptions): PdfTextConverter {
  return new SandboxedPdfTextConverter(options);
}
