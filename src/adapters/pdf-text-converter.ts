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
  | {
      readonly outcome: "unavailable";
      readonly converter: "pdftotext";
      /** Why no conversion ran; a refused binary is distinct from a missing one. */
      readonly reason: UnavailableReason;
    };

export type UnavailableReason = "missing" | "unsafe_owner" | "unsafe_mode" | "changed_during_run";

export interface PdfTextConverter {
  convert(input: Uint8Array, limits: ConverterLimits): Promise<PdfTextResult>;
}

export interface PdfTextConverterOptions {
  readonly sandbox: ConverterSandbox;
  /**
   * Absolute path of a native `pdftotext`, or null when none was found. A static
   * path bypasses discovery's owner, mode and ancestor rechecks: it is trusted as
   * given. Identity and the changed-during-run check still apply to it.
   */
  readonly executable?: string | null;
  /**
   * Re-resolves the executable at each conversion (e.g. after a Homebrew upgrade),
   * so discovery's safety checks run every time. Wins over `executable`.
   */
  readonly locate?: () => Promise<string | null | PdftotextDiscovery>;
  /** Discovery options (trusted uid and groups) applied to a `locate` result given as a string. */
  readonly discovery?: DiscoveryOptions;
  /** Clock in milliseconds, for the probe retry interval. */
  readonly now?: () => number;
}

interface KnownIdentity {
  readonly version: string;
  readonly sha256: string | null;
}

/** A failed version probe is retried at most this often. */
const PROBE_RETRY_MS = 60_000;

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
  /**
   * Groups whose write access to an ANCESTOR directory is tolerated. Defaults to the
   * macOS `admin` group (gid 80): Homebrew's stock `Cellar` is `drwxrwxr-x user:admin`,
   * and admin members can already become root. It never applies to the target file.
   */
  readonly trustedGids?: readonly number[];
  /** Stat for ancestor directories; injectable so tests can simulate other platforms. */
  readonly statDirectory?: (dir: string) => Promise<{ uid: number; gid: number; mode: number }>;
}

/**
 * The converter's own install tree. A Homebrew binary under `<prefix>/Cellar`
 * loads libraries from sibling formulae, so its tree is the prefix; otherwise
 * it is the directory above the executable's `bin`.
 */
export function pdftotextInstallRoots(executable: string): string[] {
  const cellar = executable.indexOf("/Cellar/");
  if (cellar > 0) return [executable.slice(0, cellar)];
  return [path.dirname(path.dirname(executable))];
}

const DEFAULT_TRUSTED_GIDS: readonly number[] = process.platform === "darwin" ? [80] : [];

/**
 * First candidate that is an absolute, executable regular file, resolved to its
 * real path. A resolved target not owned by root or the trusted user, or that
 * the group or others can write, is refused with a typed reason rather than skipped
 * silently; a later safe candidate still wins. The same rules apply to every ancestor
 * directory of the target, except that a root-owned sticky directory (such as `/tmp`)
 * is a safe ancestor even when world-writable.
 *
 * Trust model: the current user, root and the processes they run are trusted. This
 * does not defend against a same-user attacker, who can replace the binary or edit
 * anything the user owns; it defends against other users and loose permissions.
 */
export async function discoverPdftotext(
  candidates: readonly string[] = PDFTOTEXT_CANDIDATES,
  options: DiscoveryOptions = {},
): Promise<PdftotextDiscovery> {
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const trustedGids = options.trustedGids ?? DEFAULT_TRUSTED_GIDS;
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
      const ancestor = await unsafeAncestor(real, uid, trustedGids, options.statDirectory ?? fs.stat);
      if (ancestor !== null) {
        unsafe ??= { outcome: "unsafe", path: real, reason: ancestor };
        continue;
      }
      return { outcome: "found", executable: real };
    } catch {
      // Missing or not executable: try the next candidate.
    }
  }
  return unsafe ?? { outcome: "missing" };
}

async function unsafeAncestor(real: string, uid: number, trustedGids: readonly number[],
  statDirectory: (dir: string) => Promise<{ uid: number; gid: number; mode: number }>,
): Promise<"unsafe_owner" | "unsafe_mode" | null> {
  for (let dir = path.dirname(real); ; dir = path.dirname(dir)) {
    const stat = await statDirectory(dir);
    if (stat.uid !== 0 && stat.uid !== uid) return "unsafe_owner";
    // A root-owned sticky directory (like /tmp) stops other users from renaming or
    // replacing entries they do not own, so its write bits do not make it unsafe.
    const rootSticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (!rootSticky) {
    const groupOnly = (stat.mode & 0o022) === 0o020 && trustedGids.includes(stat.gid);
    if ((stat.mode & 0o022) !== 0 && !groupOnly) return "unsafe_mode";
    }
    if (path.dirname(dir) === dir) return null;
  }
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
  /** Identity per (path, dev, ino, size, mtime, ctime); a changed file is a new key. */
  private readonly known = new Map<string, FileIdentity>();

  constructor(private readonly options: PdfTextConverterOptions) {}

  async convert(input: Uint8Array, limits: ConverterLimits): Promise<PdfTextResult> {
    let found: PdftotextDiscovery;
    if (this.options.locate) {
      const located = await this.options.locate();
      // A located path given as a string is run through discovery's trust checks too.
      found = typeof located === "string" ? await discoverPdftotext([located], this.options.discovery) : normalize(located);
    } else {
      // A static executable is trusted as given; see the option's documentation.
      const fixed = this.options.executable ?? null;
      found = fixed === null ? { outcome: "missing" } : { outcome: "found", executable: fixed };
    }
    if (found.outcome !== "found") {
      return {
        outcome: "unavailable",
        converter: "pdftotext",
        reason: found.outcome === "unsafe" ? found.reason : "missing",
      };
    }
    const executable = found.executable;

    // Stat and hash the binary before running it; re-stat after and reject a change.
    const before = await statKey(executable);
    const identity = await this.identify(executable, before);

    const result = await this.options.sandbox.run({
      executable,
      args: ["-enc", "UTF-8", "-", "-"],
      installRoots: pdftotextInstallRoots(executable),
      sourceFormat: "pdf",
      input,
      limits,
    });
    if ((await statKey(executable)) !== before) {
      return { outcome: "unavailable", converter: "pdftotext", reason: "changed_during_run" };
    }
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
      converter: { name: "pdftotext", ...identity },
      guarantees: result.guarantees,
    };
  }

  /**
   * Residual risk: the sandbox runs a path, not a file descriptor, so a same-user
   * attacker can still swap the binary between the final stat and the exec. The
   * before/after stat comparison detects a swap that outlasts the run, not one that
   * is undone before the second stat.
   */
  private async identify(executable: string, key: string | null): Promise<KnownIdentity> {
    // A file that cannot be statted has no stable identity to cache against.
    if (key === null) return { version: (await this.probeVersion(executable)) ?? "unknown", sha256: null };
    let entry = this.known.get(key);
    if (!entry) {
      entry = { sha256: hashFile(executable), version: null, probe: null, lastFailedAt: null };
      this.known.set(key, entry);
    }
    const sha256 = await entry.sha256;
    // An unreadable file keeps its entry: the probe state still throttles and coalesces.
    const version = await this.versionOf(executable, entry);
    return { version: version ?? "unknown", sha256 };
  }

  private versionOf(executable: string, entry: FileIdentity): Promise<string | null> {
    if (entry.version !== null) return Promise.resolve(entry.version);
    if (entry.probe !== null) return entry.probe;
    const now = (this.options.now ?? Date.now)();
    if (entry.lastFailedAt !== null && now - entry.lastFailedAt < PROBE_RETRY_MS) return Promise.resolve(null);
    entry.probe = this.probeVersion(executable).then((version) => {
      entry.probe = null;
      if (version === null) entry.lastFailedAt = now;
      else entry.version = version;
      return version;
    });
    return entry.probe;
  }

  private async probeVersion(executable: string): Promise<string | null> {
    try {
      const r = await this.options.sandbox.run({
        executable,
        args: ["-v"],
        installRoots: pdftotextInstallRoots(executable),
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

interface FileIdentity {
  readonly sha256: Promise<string | null>;
  version: string | null;
  probe: Promise<string | null> | null;
  lastFailedAt: number | null;
}

function normalize(located: null | PdftotextDiscovery): PdftotextDiscovery {
  return located ?? { outcome: "missing" };
}

/** Path plus the file's identity-bearing metadata, or null when it cannot be statted. */
async function statKey(file: string): Promise<string | null> {
  try {
    const st = await fs.stat(file);
    return [file, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join("|");
  } catch {
    return null;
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
