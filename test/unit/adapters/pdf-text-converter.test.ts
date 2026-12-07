import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createDarwinConverterSandbox } from "../../../src/adapters/darwin-converter-sandbox.js";
import {
  createPdfTextConverter,
  discoverPdftotext,
  findPdftotext,
  pdftotextInstallRoots,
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
    expect(result.converter).toEqual({ name: "pdftotext", version: "26.12.0", sha256: null });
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
    expect(result).toEqual({ outcome: "unavailable", converter: "pdftotext", reason: "missing" });
    expect(requests).toEqual([]);
  });

  it("reports an unknown version rather than omitting identity when the probe fails", async () => {
    const { sandbox } = fakeSandbox(completed("text\f"), "garbage");
    const result = converted(await createPdfTextConverter({ sandbox, executable: "/x" }).convert(textPdf(["a"]), LIMITS));
    expect(result.converter).toEqual({ name: "pdftotext", version: "unknown", sha256: null });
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

describe("adapters: pdftotext discovery trust", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-pdftotext-trust-")));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function executable(name: string, mode: number): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "#!/bin/sh\n");
    fs.chmodSync(file, mode);
    return file;
  }
  const me = process.getuid?.() ?? 0;

  it("accepts a target owned by the current user and not group- or world-writable", async () => {
    const good = executable("good", 0o755);
    expect(await discoverPdftotext([good], { uid: me })).toEqual({ outcome: "found", executable: good });
  });

  // As root every fixture is root-owned, so there is no way to build a foreign owner.
  it.skipIf(me === 0)("refuses a target owned by neither root nor the current user, with a typed reason", async () => {
    const file = executable("foreign", 0o755);
    const result = await discoverPdftotext([file], { uid: me + 1 });
    expect(result).toEqual({ outcome: "unsafe", path: file, reason: "unsafe_owner" });
    expect(await findPdftotext([file], { uid: me + 1 })).toBeNull();
  });

  it.each([0o775, 0o757, 0o777])("refuses a target with mode %o that others can write", async (mode) => {
    const file = executable("writable", mode);
    expect(await discoverPdftotext([file], { uid: me })).toEqual({
      outcome: "unsafe",
      path: file,
      reason: "unsafe_mode",
    });
  });

  it("judges the symlink's resolved target, not the link", async () => {
    const target = executable("target", 0o777);
    const link = path.join(dir, "link");
    fs.symlinkSync(target, link);
    expect(await discoverPdftotext([link], { uid: me })).toMatchObject({ outcome: "unsafe", path: target });
  });

  it("refuses a target under an ancestor directory that others can write", async () => {
    const shared = path.join(dir, "shared");
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o777);
    const file = path.join(shared, "pdftotext");
    fs.writeFileSync(file, "x", { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    expect(await discoverPdftotext([file], { uid: me })).toEqual({
      outcome: "unsafe",
      path: file,
      reason: "unsafe_mode",
    });
    fs.chmodSync(shared, 0o775);
    expect(await discoverPdftotext([file], { uid: me, trustedGids: [] })).toMatchObject({
      outcome: "unsafe",
      reason: "unsafe_mode",
    });
    // A group-writable ancestor is tolerated only for an explicitly trusted group (Homebrew's Cellar is user:admin 775).
    expect(await discoverPdftotext([file], { uid: me, trustedGids: [fs.statSync(shared).gid] })).toEqual({
      outcome: "found",
      executable: file,
    });
    fs.chmodSync(shared, 0o777);
    expect(await discoverPdftotext([file], { uid: me, trustedGids: [fs.statSync(shared).gid] })).toMatchObject({
      outcome: "unsafe",
    });
    fs.chmodSync(shared, 0o755);
    expect(await discoverPdftotext([file], { uid: me })).toEqual({ outcome: "found", executable: file });
  });

  it("refuses a group-writable target even when its group is trusted", async () => {
    const file = executable("group-writable", 0o775);
    expect(await discoverPdftotext([file], { uid: me, trustedGids: [fs.statSync(file).gid] })).toEqual({
      outcome: "unsafe",
      path: file,
      reason: "unsafe_mode",
    });
  });

  it("accepts a root-owned sticky world-writable ancestor like /tmp, and refuses a non-sticky one", async () => {
    const shared = path.join(dir, "tmp-like");
    fs.mkdirSync(shared);
    const file = path.join(shared, "pdftotext");
    fs.writeFileSync(file, "x", { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    const real = fs.statSync(shared);
    const simulate = (uid: number, mode: number) => async (d: string) =>
      d === shared ? { uid, gid: real.gid, mode } : fs.promises.stat(d);
    const opts = { uid: me, trustedGids: [] as number[] };

    expect(await discoverPdftotext([file], { ...opts, statDirectory: simulate(0, 0o41777) })).toEqual({
      outcome: "found",
      executable: file,
    });
    expect(await discoverPdftotext([file], { ...opts, statDirectory: simulate(0, 0o40777) })).toEqual({
      outcome: "unsafe",
      path: file,
      reason: "unsafe_mode",
    });
    // Sticky does not excuse a directory owned by an untrusted user.
    expect(await discoverPdftotext([file], { ...opts, statDirectory: simulate(me + 12345, 0o41777) })).toMatchObject({
      outcome: "unsafe",
      reason: "unsafe_owner",
    });
  });

  it("skips an unsafe candidate only when a later safe one exists, and reports unsafe over missing", async () => {
    const bad = executable("bad", 0o777);
    const good = executable("good", 0o755);
    expect(await discoverPdftotext([bad, good], { uid: me })).toEqual({ outcome: "found", executable: good });
    expect(await discoverPdftotext([path.join(dir, "none"), bad], { uid: me })).toMatchObject({
      outcome: "unsafe",
    });
    expect(await discoverPdftotext([path.join(dir, "none")], { uid: me })).toEqual({ outcome: "missing" });
  });
});

describe("adapters: pdftotext identity and re-resolution", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-pdftotext-id-")));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("records the SHA-256 of the executable alongside the version", async () => {
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "binary-one");
    const { sandbox } = fakeSandbox(completed("t\f"));
    const result = converted(await createPdfTextConverter({ sandbox, executable: file }).convert(textPdf(["a"]), LIMITS));
    expect(result.converter.sha256).toBe(crypto.createHash("sha256").update("binary-one").digest("hex"));
  });

  it("retries the version probe after a transient failure instead of caching unknown", async () => {
    const calls: string[][] = [];
    let probes = 0;
    const sandbox: ConverterSandbox = {
      run(request) {
        calls.push([...request.args]);
        if (request.args.includes("-v")) {
          probes += 1;
          if (probes === 1) {
            return Promise.resolve({ outcome: "failed", exitCode: 1, signal: null, stderr: "", guarantees: GUARANTEES });
          }
          return Promise.resolve({
            outcome: "completed",
            stdout: new Uint8Array(),
            stderr: "pdftotext version 26.12.0\n",
            stderrTruncated: false,
            guarantees: GUARANTEES,
          });
        }
        return Promise.resolve(completed("t\f"));
      },
    };
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "binary");
    let clock = 0;
    const converter = createPdfTextConverter({ sandbox, executable: file, now: () => clock });
    expect(converted(await converter.convert(textPdf(["a"]), LIMITS)).converter.version).toBe("unknown");
    clock += 61_000;
    expect(converted(await converter.convert(textPdf(["a"]), LIMITS)).converter.version).toBe("26.12.0");
    // Once known, the version is cached.
    await converter.convert(textPdf(["a"]), LIMITS);
    expect(probes).toBe(2);
  });

  it("re-resolves the executable at each conversion so an upgraded Cellar path is used", async () => {
    const oldPath = path.join(dir, "Cellar-1", "pdftotext");
    const newPath = path.join(dir, "Cellar-2", "pdftotext");
    fs.mkdirSync(path.dirname(oldPath));
    fs.mkdirSync(path.dirname(newPath));
    fs.writeFileSync(oldPath, "old", { mode: 0o755 });
    fs.writeFileSync(newPath, "new", { mode: 0o755 });
    fs.chmodSync(oldPath, 0o755);
    fs.chmodSync(newPath, 0o755);
    const link = path.join(dir, "pdftotext-link");
    fs.symlinkSync(oldPath, link);
    const { sandbox, requests } = fakeSandbox(completed("t\f"));
    const converter = createPdfTextConverter({ sandbox, locate: () => findPdftotext([link]) });

    const first = converted(await converter.convert(textPdf(["a"]), LIMITS));
    expect(first.converter.sha256).toBe(crypto.createHash("sha256").update("old").digest("hex"));

    // brew upgrade: the old Cellar version is removed and the link now points at the new one.
    fs.rmSync(oldPath);
    fs.rmSync(link);
    fs.symlinkSync(newPath, link);
    const second = converted(await converter.convert(textPdf(["a"]), LIMITS));
    expect(second.converter.sha256).toBe(crypto.createHash("sha256").update("new").digest("hex"));
    expect(requests.filter((r) => !r.args.includes("-v")).map((r) => r.executable)).toEqual([oldPath, newPath]);
  });

  it("is unavailable when the located executable disappears", async () => {
    const { sandbox } = fakeSandbox(completed("t\f"));
    const converter = createPdfTextConverter({ sandbox, locate: () => Promise.resolve(null) });
    expect(await converter.convert(textPdf(["a"]), LIMITS)).toEqual({
      outcome: "unavailable",
      converter: "pdftotext",
      reason: "missing",
    });
  });

  it("distinguishes a refused binary from a missing one in the unavailable result", async () => {
    const { sandbox, requests } = fakeSandbox(completed("t\f"));
    for (const reason of ["unsafe_owner", "unsafe_mode"] as const) {
      const converter = createPdfTextConverter({
        sandbox,
        locate: () => Promise.resolve({ outcome: "unsafe", path: "/p", reason }),
      });
      expect(await converter.convert(textPdf(["a"]), LIMITS)).toEqual({
        outcome: "unavailable",
        converter: "pdftotext",
        reason,
      });
    }
    expect(requests).toEqual([]);
  });

  it("keys identity on file metadata, so overwriting the binary in place changes the hash", async () => {
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "aaaa", { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    const { sandbox } = fakeSandbox(completed("t\f"));
    const converter = createPdfTextConverter({ sandbox, executable: file });
    const first = converted(await converter.convert(textPdf(["a"]), LIMITS));
    // Same path, inode and size; only the content and mtime change.
    fs.writeFileSync(file, "bbbb");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    const second = converted(await converter.convert(textPdf(["a"]), LIMITS));
    expect(first.converter.sha256).toBe(crypto.createHash("sha256").update("aaaa").digest("hex"));
    expect(second.converter.sha256).toBe(crypto.createHash("sha256").update("bbbb").digest("hex"));
  });

  it("rejects a conversion when the binary changes while it runs", async () => {
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "aaaa", { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    const sandbox: ConverterSandbox = {
      run(request) {
        if (!request.args.includes("-v")) {
          fs.writeFileSync(file, "evil");
          const later = new Date(Date.now() + 5000);
          fs.utimesSync(file, later, later);
          return Promise.resolve(completed("t\f"));
        }
        return Promise.resolve({
          outcome: "completed",
          stdout: new Uint8Array(),
          stderr: "pdftotext version 1.0\n",
          stderrTruncated: false,
          guarantees: GUARANTEES,
        });
      },
    };
    const result = await createPdfTextConverter({ sandbox, executable: file }).convert(textPdf(["a"]), LIMITS);
    expect(result).toEqual({ outcome: "unavailable", converter: "pdftotext", reason: "changed_during_run" });
    expect(result).not.toHaveProperty("text");
  });

  function probeReply(stderr: string): ConverterRunResult {
    return { outcome: "completed", stdout: new Uint8Array(), stderr, stderrTruncated: false, guarantees: GUARANTEES };
  }

  it("coalesces concurrent probes into one in-flight probe", async () => {
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "bin", { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    let probes = 0;
    let release: (r: ConverterRunResult) => void = () => undefined;
    let probeStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    const sandbox: ConverterSandbox = {
      run(request) {
        if (!request.args.includes("-v")) return Promise.resolve(completed("t\f"));
        probes += 1;
        probeStarted();
        return new Promise<ConverterRunResult>((resolve) => {
          release = resolve;
        });
      },
    };
    const converter = createPdfTextConverter({ sandbox, executable: file });
    const first = converter.convert(textPdf(["a"]), LIMITS);
    await started;
    const others = [converter.convert(textPdf(["a"]), LIMITS), converter.convert(textPdf(["a"]), LIMITS)];
    // Let the others reach the pending probe through real filesystem round trips.
    for (let i = 0; i < 8; i += 1) await fs.promises.stat(file);
    expect(probes).toBe(1);
    release(probeReply("pdftotext version 2.0\n"));
    const results = await Promise.all([first, ...others]);
    expect(results.map((r) => converted(r).converter.version)).toEqual(["2.0", "2.0", "2.0"]);
    expect(probes).toBe(1);
  });

  it("retries a failed probe at most once per 60 seconds and keeps the hash", async () => {
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "bin", { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    let probes = 0;
    let succeed = false;
    const sandbox: ConverterSandbox = {
      run(request) {
        if (!request.args.includes("-v")) return Promise.resolve(completed("t\f"));
        probes += 1;
        return Promise.resolve(
          succeed
            ? probeReply("pdftotext version 2.0\n")
            : { outcome: "failed", exitCode: 1, signal: null, stderr: "", guarantees: GUARANTEES },
        );
      },
    };
    let clock = 1_000_000;
    const converter = createPdfTextConverter({ sandbox, executable: file, now: () => clock });
    const first = converted(await converter.convert(textPdf(["a"]), LIMITS));
    expect(first.converter.version).toBe("unknown");
    expect(first.converter.sha256).toBe(crypto.createHash("sha256").update("bin").digest("hex"));

    clock += 30_000;
    succeed = true;
    expect(converted(await converter.convert(textPdf(["a"]), LIMITS)).converter.version).toBe("unknown");
    expect(probes).toBe(1);

    clock += 31_000;
    expect(converted(await converter.convert(textPdf(["a"]), LIMITS)).converter.version).toBe("2.0");
    expect(probes).toBe(2);
  });

  // As root an unreadable file is still readable, so the hash cannot be made to fail.
  it.skipIf(process.getuid?.() === 0)("keeps probe throttling when the executable cannot be hashed", async () => {
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "bin");
    fs.chmodSync(file, 0o111);
    let probes = 0;
    const sandbox: ConverterSandbox = {
      run(request) {
        if (!request.args.includes("-v")) return Promise.resolve(completed("t\f"));
        probes += 1;
        return Promise.resolve({ outcome: "failed", exitCode: 1, signal: null, stderr: "", guarantees: GUARANTEES });
      },
    };
    const clock = 5_000_000;
    const converter = createPdfTextConverter({ sandbox, executable: file, now: () => clock });
    const first = converted(await converter.convert(textPdf(["a"]), LIMITS));
    expect(first.converter.sha256).toBeNull();
    await converter.convert(textPdf(["a"]), LIMITS);
    await converter.convert(textPdf(["a"]), LIMITS);
    expect(probes).toBe(1);
  });

  it("applies discovery's trust checks to a located path given as a string", async () => {
    const file = path.join(dir, "pdftotext");
    fs.writeFileSync(file, "bin");
    fs.chmodSync(file, 0o777);
    const { sandbox, requests } = fakeSandbox(completed("t\f"));
    const converter = createPdfTextConverter({ sandbox, locate: () => Promise.resolve(file) });
    expect(await converter.convert(textPdf(["a"]), LIMITS)).toEqual({
      outcome: "unavailable",
      converter: "pdftotext",
      reason: "unsafe_mode",
    });
    expect(requests).toEqual([]);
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

describe("adapters: pdftotext install roots", () => {
  it("uses the package-manager prefix for a Cellar binary and the parent of bin otherwise", () => {
    expect(pdftotextInstallRoots("/opt/homebrew/Cellar/poppler/1.0/bin/pdftotext")).toEqual(["/opt/homebrew"]);
    expect(pdftotextInstallRoots("/opt/tools/poppler/bin/pdftotext")).toEqual(["/opt/tools/poppler"]);
  });
});
