import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createDarwinConverterSandbox } from "../../../src/adapters/darwin-converter-sandbox.js";
import type {
  ConverterLimits,
  ConverterRunRequest,
  ConverterRunResult,
} from "../../../src/ports/converter-sandbox.js";

const LIMITS: ConverterLimits = {
  timeoutMs: 10_000,
  maxOutputBytes: 1024 * 1024,
  maxStderrBytes: 4096,
  maxMemoryBytes: 256 * 1024 * 1024,
};

const PLAIN_PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");
const DECODER = new TextDecoder();

let root = "";

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-converter-sandbox-")));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function request(overrides: Partial<ConverterRunRequest>): ConverterRunRequest {
  return {
    executable: "/bin/cat",
    args: [],
    sourceFormat: "pdf",
    input: PLAIN_PDF,
    limits: LIMITS,
    ...overrides,
  };
}

function sh(script: string, overrides: Partial<ConverterRunRequest> = {}): ConverterRunRequest {
  // /bin/sh on macOS is a shim that execs another shell, which the
  // exec-only-the-converter rule denies; bash is the converter itself.
  return request({ executable: "/bin/bash", args: ["-c", script], ...overrides });
}

function perl(script: string, ...args: string[]): ConverterRunRequest {
  return request({ executable: "/usr/bin/perl", args: ["-e", script, ...args] });
}

function scratchRoot(): string {
  const dir = path.join(root, "scratch");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// stdout is a byte array, so JSON.stringify alone would hide its text.
function visibleText(result: ConverterRunResult): string {
  return result.outcome === "completed" ? `${DECODER.decode(result.stdout)}${result.stderr}` : JSON.stringify(result);
}

function outcomeOf(result: ConverterRunResult): string {
  return result.outcome === "limit_exceeded" ? `limit_exceeded:${result.limit}` : result.outcome;
}

// Request refusals must not depend on the host: this sandbox claims darwin
// but has no kernel sandbox tool, so it could never run a converter.
function hostNeutralSandbox(): ReturnType<typeof createDarwinConverterSandbox> {
  return createDarwinConverterSandbox({
    scratchRoot: scratchRoot(),
    platform: "darwin",
    sandboxExecPath: path.join(root, "no-such-sandbox-exec"),
  });
}

describe("adapters: converter sandbox refusals", () => {
  it("refuses on a platform without a supported sandbox instead of running unsandboxed", async () => {
    const marker = path.join(root, "ran");
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot(), platform: "linux" });
    const result = await sandbox.run(sh(`echo ran > ${marker}`));
    expect(result).toMatchObject({ outcome: "refused", reason: "unsupported_platform" });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("refuses when the kernel sandbox tool is missing", async () => {
    const sandbox = createDarwinConverterSandbox({
      scratchRoot: scratchRoot(),
      platform: "darwin",
      sandboxExecPath: path.join(root, "no-such-sandbox-exec"),
    });
    const result = await sandbox.run(request({}));
    expect(result).toMatchObject({ outcome: "refused", reason: "unsupported_platform" });
  });

  it("refuses invalid requests before running anything", async () => {
    const sandbox = hostNeutralSandbox();
    const invalid: ConverterRunRequest[] = [
      request({ executable: "cat" }),
      request({ limits: { ...LIMITS, timeoutMs: 0 } }),
      request({ limits: { ...LIMITS, maxOutputBytes: -1 } }),
      request({ limits: { ...LIMITS, maxMemoryBytes: Number.NaN } }),
      request({ limits: { ...LIMITS, maxStderrBytes: 1.5 } }),
    ];
    const results = await Promise.all(invalid.map((r) => sandbox.run(r)));
    expect(results.map((r) => r.outcome === "refused" ? r.reason : r.outcome))
      .toEqual(Array<string>(invalid.length).fill("invalid_request"));
  });

  it("refuses unsupported source formats", async () => {
    const sandbox = hostNeutralSandbox();
    const result = await sandbox.run({ ...request({}), sourceFormat: "docx" as unknown as "pdf" });
    expect(result).toMatchObject({ outcome: "refused", reason: "unsupported_source_format" });
  });

  it("refuses PDFs with active content before starting the converter", async () => {
    const marker = path.join(scratchRoot(), "ran");
    const sandbox = hostNeutralSandbox();
    const input = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /OpenAction << /S /J#61vaScript >> >> endobj\n");
    const result = await sandbox.run(sh(`echo ran > ${marker}`, { input }));
    expect(result).toEqual({ outcome: "refused", reason: "active_content", details: ["/JavaScript", "/OpenAction"] });
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe.runIf(process.platform === "darwin")("adapters: darwin converter sandbox enforcement", () => {
  it("returns the converter's output and the guarantees that applied", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot(), memorySampleIntervalMs: 25 });
    const result = await sandbox.run(request({}));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    expect(result.stdout).toEqual(PLAIN_PDF);
    expect(result.guarantees).toEqual({
      network: "denied-by-kernel-sandbox",
      subprocesses: "denied-by-kernel-sandbox",
      exec: "converter-only",
      ipc: "mach-lookup-denied",
      signals: "self-only",
      posixIpc: "denied",
      fileWrites: "scratch-directory-only",
      fileReads: "allowlist-only",
      environment: "fixed-sanitized",
      time: "supervisor-kill",
      output: "supervisor-kill",
      memory: { mechanism: "sampled-rss", sampleIntervalMs: 25 },
      activeContentScreen: "uncompressed-bytes-only",
    });
  });

  it("denies reading files outside the allowlist and allows a declared install root", async () => {
    const secretDir = path.join(root, "home");
    fs.mkdirSync(secretDir);
    const secret = path.join(secretDir, ".gitconfig");
    fs.writeFileSync(secret, "SECRET-TOKEN-4242");
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    // `read` is a builtin: command substitution would fork, which is denied for another reason.
    const script = `read -r line < ${secret} || [ -n "$line" ] || exit 3; printf '%s' "$line"`;

    const denied = await sandbox.run(sh(script));
    expect(denied.outcome).toBe("failed");
    if (denied.outcome === "failed") expect(denied.stderr).toContain("Operation not permitted");
    expect(visibleText(denied)).not.toContain("SECRET-TOKEN-4242");

    // Control: the same read succeeds once its directory is a declared install root.
    const allowed = await sandbox.run(sh(script, { installRoots: [secretDir] }));
    expect(allowed.outcome).toBe("completed");
    if (allowed.outcome !== "completed") return;
    expect(DECODER.decode(allowed.stdout)).toBe("SECRET-TOKEN-4242");
  });

  it("denies listing directories outside the allowlist", async () => {
    const dir = path.join(root, "listed");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "visible-name"), "x");
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const script = `for f in ${dir}/*; do printf '%s' "$f"; done`;
    const denied = await sandbox.run(sh(script));
    expect(visibleText(denied)).not.toContain("visible-name");
    // Control: the glob does list the directory once it is an install root.
    const allowed = await sandbox.run(sh(script, { installRoots: [dir] }));
    expect(allowed.outcome).toBe("completed");
    if (allowed.outcome !== "completed") return;
    expect(DECODER.decode(allowed.stdout)).toContain("visible-name");
  });

  it("still reads the scratch directory it writes", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(sh(`echo hi > t.txt; read -r line < t.txt; printf '%s' "$line"`));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    expect(DECODER.decode(result.stdout)).toBe("hi");
  });

  it("refuses install roots that are relative or the filesystem root", async () => {
    const sandbox = hostNeutralSandbox();
    const results = await Promise.all([
      sandbox.run(request({ installRoots: ["relative/dir"] })),
      sandbox.run(request({ installRoots: ["/"] })),
    ]);
    expect(results.map((r) => r.outcome === "refused" ? r.reason : r.outcome))
      .toEqual(["invalid_request", "invalid_request"]);
  });

  it("denies network connections", async () => {
    let connections = 0;
    const server = net.createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("server has no TCP address");
    try {
      const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
      const result = await sandbox.run(request({
        executable: "/usr/bin/nc",
        args: ["-z", "-w", "2", "127.0.0.1", String(address.port)],
      }));
      expect(result).toMatchObject({ outcome: "failed" });
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  });

  it("denies starting subprocesses", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    // The shell forks to run /bin/echo because it is not the last command.
    const result = await sandbox.run(sh("/bin/echo forked; exit 0"));
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.stderr).toContain("fork");
  });

  it("denies executing any program other than the converter", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(sh("exec /usr/bin/id -u"));
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.stderr).toContain("Operation not permitted");
  });

  it("denies system service lookups", async () => {
    // getpwuid for a directory-service account resolves through a Mach service.
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(perl("print defined(scalar getpwuid($<)) ? 'resolved' : 'denied';"));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    expect(DECODER.decode(result.stdout)).toBe("denied");
  });

  it("denies signalling any process other than the converter itself", async () => {
    // Signal 0 checks permission without delivering a signal; the parent is
    // the supervisor (this test process), owned by the same user.
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(perl(
      "use POSIX qw(EPERM); print kill(0, getppid()) ? 'allowed' : ($! == EPERM ? 'EPERM' : 'other');"
        + " print kill(0, $$) ? ' self-ok' : ' self-denied';",
      // ' self-ok' does not guard `(allow signal (target self))`: macOS permits self-signals without it.
    ));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    expect(DECODER.decode(result.stdout)).toBe("EPERM self-ok");
  });

  it("denies POSIX shared memory and semaphores", async () => {
    // Perl has no shm_open or sem_open builtin. macOS <sys/syscall.h>:
    // 266 SYS_shm_open, 267 SYS_shm_unlink, 268 SYS_sem_open, 270 SYS_sem_unlink.
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(perl(
      "use POSIX qw(O_CREAT O_RDWR); my $n = \"/graft-sandbox-probe-$$\";"
        + " my $fd = syscall(266, $n, O_CREAT | O_RDWR, 0600);"
        + " if ($fd >= 0) { syscall(267, $n); print 'shm:allowed'; } else { print 'shm:denied'; }"
        + " my $sem = syscall(268, $n, O_CREAT, 0600, 1);"
        + " if ($sem != -1) { syscall(270, $n); print ' sem:allowed'; } else { print ' sem:denied'; }",
    ));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    expect(DECODER.decode(result.stdout)).toBe("shm:denied sem:denied");
  });

  it("confines writes to the scratch directory", async () => {
    const outside = path.join(root, "outside");
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(perl(
      "open(my $o, '>', $ARGV[0]) and print \"outside-written\\n\";"
        + " open(my $i, '>', 'inside') or die; print $i 'x'; close $i; print \"inside\\n\";",
      outside,
    ));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    expect(DECODER.decode(result.stdout)).toBe("inside\n");
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("gives the converter only the fixed environment", async () => {
    vi.stubEnv("GRAFT_SANDBOX_SECRET_PROBE", "leak");
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(request({ executable: "/usr/bin/env" }));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    const names = DECODER.decode(result.stdout).trim().split("\n").map((line) => line.split("=")[0]).sort();
    expect(names).toEqual(["HOME", "LC_ALL", "PATH", "TMPDIR"]);
  });

  it("kills a converter that passes its deadline", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const started = Date.now();
    const result = await sandbox.run(request({ executable: "/bin/sleep", args: ["30"], limits: { ...LIMITS, timeoutMs: 300 } }));
    expect(outcomeOf(result)).toBe("limit_exceeded:time");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("kills a converter whose output exceeds the cap", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(request({ executable: "/usr/bin/yes", limits: { ...LIMITS, maxOutputBytes: 64 * 1024 } }));
    expect(outcomeOf(result)).toBe("limit_exceeded:output");
  });

  it("truncates standard error at its cap", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot() });
    const result = await sandbox.run(sh("i=0; while [ $i -lt 200 ]; do echo 0123456789 >&2; i=$((i+1)); done", {
      limits: { ...LIMITS, maxStderrBytes: 100 },
    }));
    expect(result.outcome).toBe("completed");
    if (result.outcome !== "completed") return;
    expect(result.stderr.length).toBe(100);
    expect(result.stderrTruncated).toBe(true);
  });

  it("kills a converter whose resident memory exceeds the cap", async () => {
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratchRoot(), memorySampleIntervalMs: 20 });
    const result = await sandbox.run(request({
      executable: "/usr/bin/perl",
      args: ["-e", "my $x = 'a' x 300_000_000; sleep 10;"],
      limits: { ...LIMITS, maxMemoryBytes: 64 * 1024 * 1024 },
    }));
    expect(outcomeOf(result)).toBe("limit_exceeded:memory");
  });

  it("gives concurrent runs separate scratch directories and removes them afterwards", async () => {
    const scratch = scratchRoot();
    const sandbox = createDarwinConverterSandbox({ scratchRoot: scratch });
    const script = "use Cwd; opendir(my $d, '.') or die; my @e = grep { !/^\\.\\.?$/ } readdir $d;"
      + " open(my $f, '>', 'mine') or die; print scalar(@e), ' ', getcwd();";
    const results = await Promise.all([0, 1, 2].map(() => sandbox.run(perl(script))));
    const lines = results.map((r) => r.outcome === "completed" ? DECODER.decode(r.stdout) : r.outcome);
    expect(lines.map((line) => line.split(" ")[0])).toEqual(["0", "0", "0"]);
    const dirs = lines.map((line) => line.slice(2));
    expect(new Set(dirs).size).toBe(3);
    for (const dir of dirs) expect(path.dirname(dir)).toBe(scratch);
    expect(fs.readdirSync(scratch)).toEqual([]);
  });
});
