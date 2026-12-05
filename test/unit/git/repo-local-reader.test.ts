import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { createHash } from "node:crypto";
import {
  assertNeutralRepoLocalStore,
  RepoLocalStoreChangedError,
  RepoLocalStoreRefusedError,
  withStableRepoLocalStore,
} from "../../../src/git/hardened-git.js";
import {
  isSafeTreeEntryName,
  listStoreRefs,
  readStoreObject,
  readStoreTree,
  RepoLocalReadRefusedError,
  walkStoreTree,
} from "../../../src/git/repo-local-reader.js";

// G9.1: every hostile input is planted for real in a hermetic temp store.
// Where Git itself would act on the input, a calibration run of ordinary Git
// (ambient, no preflight) shows the effect first; the hardened path must then
// refuse.

interface Run {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

let root: string;
let store: string;
/** The repository root: the trusted directory the store lives under. */
let repo: string;
let trustedRoot: string;
let outside: string;
let ambient: Record<string, string>;

function spawn(args: readonly string[], input = "", timeout = 20_000): Run {
  const result = spawnSync("git", [...args], {
    env: ambient, input, encoding: "utf-8", timeout, stdio: ["pipe", "pipe", "pipe"],
  });
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

/** Ordinary Git against the store: the calibration path with no preflight. */
function ambientGit(args: readonly string[], input = "", timeout = 20_000): Run {
  return spawn([`--git-dir=${store}`, ...args], input, timeout);
}

function must(run: Run): string {
  if (run.status !== 0) throw new Error(`git failed (${String(run.status)}): ${run.stderr}`);
  return run.stdout.trim();
}

function writeBlob(content: string, gitDir = store): string {
  return must(spawn([`--git-dir=${gitDir}`, "hash-object", "-w", "--stdin"], content));
}

function mktree(lines: string): string {
  return must(ambientGit(["mktree"], lines));
}

function writeCommit(): string {
  const tree = mktree(`100644 blob ${writeBlob("hello\n")}\ta.txt\n`);
  return must(ambientGit(["commit-tree", tree, "-m", "c"]));
}

/** A commit in the store under `dir`, for decoy stores. */
function writeBlobCommit(dir: string): string {
  const gitDir = path.join(dir, "store.git");
  const blob = writeBlob("decoy\n", gitDir);
  const tree = must(spawn([`--git-dir=${gitDir}`, "mktree"], `100644 blob ${blob}\tdecoy.txt\n`));
  return must(spawn([`--git-dir=${gitDir}`, "commit-tree", tree, "-m", "d"]));
}

/** The newest mtime or ctime of any entry from the store's parent down. */
function latestStampNs(dir: string): bigint {
  let newest = 0n;
  const visit = (entry: string): void => {
    const stat = fs.lstatSync(entry, { bigint: true });
    for (const stamp of [stat.mtimeNs, stat.ctimeNs]) if (stamp > newest) newest = stamp;
    if (stat.isDirectory()) for (const name of fs.readdirSync(entry)) visit(path.join(entry, name));
  };
  visit(dir);
  return newest;
}

/** Move a store path outside the store and leave a symlink in its place. */
function replaceWithSymlink(relative: string, target: string): void {
  fs.rmSync(path.join(store, relative), { recursive: true, force: true });
  fs.symlinkSync(target, path.join(store, relative));
}

function mkfifo(file: string): void {
  const made = spawnSync("mkfifo", [file]);
  if (made.status !== 0) throw new Error(`mkfifo failed: ${String(made.stderr)}`);
}

/** The refusal code of a read the reader must refuse. */
async function readRefusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(RepoLocalReadRefusedError);
  return error instanceof RepoLocalReadRefusedError ? error.code : "";
}

async function refusalReasons(promise: Promise<unknown>): Promise<readonly string[]> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(RepoLocalStoreRefusedError);
  return error instanceof RepoLocalStoreRefusedError ? error.reasons : [];
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "graft-repo-local-reader-"));
  repo = path.join(root, "repo");
  // Callers pass the Graft-managed directory, not the repository root.
  trustedRoot = path.join(repo, ".graft");
  store = path.join(trustedRoot, "store.git");
  outside = path.join(root, "outside");
  const home = path.join(root, "home");
  for (const dir of [outside, home, path.join(root, "xdg"), trustedRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  ambient = {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  must(spawn(["init", "--bare", "--quiet", store]));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("store walk: symlinks Git would read through", () => {
  it("refuses a symlinked packed-refs that injects a ref from outside the store", async () => {
    const commit = writeCommit();
    const file = path.join(outside, "packed-refs");
    fs.writeFileSync(file, `${commit} refs/heads/leaked\n`);
    replaceWithSymlink("packed-refs", file);

    expect(must(ambientGit(["for-each-ref", "--format=%(refname)"]))).toBe("refs/heads/leaked");
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient))).toContain("packed-refs is a symlink");
  });

  it("refuses a symlinked HEAD", async () => {
    const file = path.join(outside, "HEAD");
    fs.writeFileSync(file, "ref: refs/heads/leaked\n");
    replaceWithSymlink("HEAD", file);

    // No calibration: current Git already rejects a HEAD symlink that does not
    // point into refs/. The walk refuses it regardless of the Git version.
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient))).toContain("HEAD is a symlink");
  });

  it("refuses a symlinked index that lists files from another repository", async () => {
    const work = path.join(outside, "work");
    must(spawn(["init", "--quiet", work]));
    fs.writeFileSync(path.join(work, "secret.txt"), "s\n");
    must(spawn(["-C", work, "add", "secret.txt"]));
    replaceWithSymlink("index", path.join(work, ".git", "index"));

    expect(must(ambientGit(["ls-files"]))).toBe("secret.txt");
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient))).toContain("index is a symlink");
  });

  it("refuses symlinked logs that inject a reflog from outside the store", async () => {
    const commit = writeCommit();
    must(ambientGit(["update-ref", "refs/heads/main", commit]));
    const logs = path.join(outside, "logs");
    fs.mkdirSync(path.join(logs, "refs", "heads"), { recursive: true });
    fs.writeFileSync(
      path.join(logs, "refs", "heads", "main"),
      `${"0".repeat(40)} ${commit} t <t@example.invalid> 1 +0000\tleaked\n`,
    );
    replaceWithSymlink("logs", logs);

    expect(must(ambientGit(["log", "-g", "--format=%gs", "main"]))).toBe("leaked");
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient))).toContain("logs is a symlink");
  });

  it("refuses a symlinked objects/pack that serves another repository's objects", async () => {
    const other = path.join(outside, "other.git");
    must(spawn(["init", "--bare", "--quiet", other]));
    const foreign = writeBlob("foreign\n", other);
    must(spawn([`--git-dir=${other}`, "pack-objects", "-q", path.join(other, "objects", "pack", "pack")], `${foreign}\n`));
    fs.rmSync(path.join(other, "objects", foreign.slice(0, 2)), { recursive: true });
    replaceWithSymlink("objects/pack", path.join(other, "objects", "pack"));

    expect(must(ambientGit(["cat-file", "-p", foreign]))).toBe("foreign");
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient))).toContain("objects/pack is a symlink");
  });

  it("refuses a symlinked loose ref and a symlinked loose object", async () => {
    const commit = writeCommit();
    fs.writeFileSync(path.join(outside, "ref"), `${commit}\n`);
    fs.symlinkSync(path.join(outside, "ref"), path.join(store, "refs", "heads", "x"));
    const other = path.join(outside, "other.git");
    must(spawn(["init", "--bare", "--quiet", other]));
    const foreign = writeBlob("foreign\n", other);
    const fanout = path.join(store, "objects", foreign.slice(0, 2));
    fs.mkdirSync(fanout, { recursive: true });
    fs.symlinkSync(path.join(other, "objects", foreign.slice(0, 2), foreign.slice(2)), path.join(fanout, foreign.slice(2)));

    expect(must(ambientGit(["rev-parse", "refs/heads/x"]))).toBe(commit);
    expect(must(ambientGit(["cat-file", "-p", foreign]))).toBe("foreign");
    const reasons = await refusalReasons(assertNeutralRepoLocalStore(store, ambient));
    expect(reasons).toContain("refs/heads/x is a symlink");
    expect(reasons).toContain(`objects/${foreign.slice(0, 2)}/${foreign.slice(2)} is a symlink`);
  });

  it.each([
    ["objects/info/commit-graph", (): void => {
      const fifo = path.join(outside, "commit-graph");
      mkfifo(fifo);
      replaceWithSymlink("objects/info/commit-graph", fifo);
    }],
    ["objects/info/commit-graphs", (): void => {
      must(ambientGit(["commit-graph", "write", "--reachable", "--split"]));
      const chainDir = path.join(outside, "commit-graphs");
      fs.mkdirSync(chainDir);
      const chain = fs.readFileSync(path.join(store, "objects", "info", "commit-graphs", "commit-graph-chain"), "utf-8");
      fs.writeFileSync(path.join(chainDir, "commit-graph-chain"), chain);
      mkfifo(path.join(chainDir, `graph-${chain.trim()}.graph`));
      replaceWithSymlink("objects/info/commit-graphs", chainDir);
    }],
  ])("refuses a symlinked %s that would block Git on a FIFO", async (relative, plant) => {
    must(ambientGit(["update-ref", "refs/heads/main", writeCommit()]));
    plant();

    // Calibration: ordinary Git opens the FIFO and blocks until killed.
    const blocked = ambientGit(["rev-list", "main"], "", 2_000);
    expect(blocked.signal).not.toBeNull();
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient))).toContain(`${relative} is a symlink`);
  });
});

describe("store walk: special files and bounds", () => {
  it("refuses a hard-linked packed-refs that another path can rewrite", async () => {
    const commit = writeCommit();
    const file = path.join(outside, "packed-refs");
    fs.writeFileSync(file, `${commit} refs/heads/one\n`);
    fs.linkSync(file, path.join(store, "packed-refs"));

    // Calibration: writing the outside path changes what Git reports for the store.
    fs.writeFileSync(file, `${commit} refs/heads/leaked\n`);
    expect(must(ambientGit(["for-each-ref", "--format=%(refname)"]))).toBe("refs/heads/leaked");
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient))).toContain("packed-refs has 2 hard links");
  });

  it("refuses a FIFO in place of packed-refs, which would block Git", async () => {
    mkfifo(path.join(store, "packed-refs"));

    const blocked = ambientGit(["for-each-ref"], "", 2_000);
    expect(blocked.signal).not.toBeNull();
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient)))
      .toContain("packed-refs is not a regular file or directory");
  });

  it("accepts a fresh store under default bounds and refuses one beyond each bound", async () => {
    writeCommit();
    await expect(assertNeutralRepoLocalStore(store, ambient)).resolves.toBeUndefined();

    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient, { maxEntries: 5 })))
      .toContain("the store has more than 5 entries");
    fs.mkdirSync(path.join(store, "refs", "heads", "a", "b", "c"), { recursive: true });
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient, { maxDepth: 4 })))
      .toContain("refs/heads/a/b/c is nested deeper than 4");
    fs.writeFileSync(path.join(store, "description"), "x".repeat(4096));
    expect(await refusalReasons(assertNeutralRepoLocalStore(store, ambient, { maxFileBytes: 1024 })))
      .toContain("description is larger than 1024 bytes");
  });
});

describe("the window between preflight and use", () => {
  it("refuses a result when a symlink was planted and removed during the read", async () => {
    const commit = writeCommit();
    must(ambientGit(["update-ref", "refs/heads/main", commit]));
    must(ambientGit(["pack-refs", "--all"]));
    const original = fs.readFileSync(path.join(store, "packed-refs"));
    const file = path.join(outside, "packed-refs");
    fs.writeFileSync(file, `${commit} refs/heads/leaked\n`);

    let seenDuringRead = "";
    const read = withStableRepoLocalStore(store, async (run) => {
      replaceWithSymlink("packed-refs", file);
      seenDuringRead = (await run(["for-each-ref", "--format=%(refname)"])).stdout.trim();
      fs.rmSync(path.join(store, "packed-refs"));
      fs.writeFileSync(path.join(store, "packed-refs"), original);
      return seenDuringRead;
    }, { env: ambient, trustedRoot });

    await expect(read).rejects.toThrow(RepoLocalStoreChangedError);
    // Calibration: Git did read through the planted symlink inside the window.
    expect(seenDuringRead).toBe("refs/heads/leaked");
  });

  it("refuses a result when the planted entry was removed and the directory mtime restored", async () => {
    const commit = writeCommit();
    must(ambientGit(["update-ref", "refs/heads/main", commit]));
    const refsHeads = path.join(store, "refs", "heads");
    let restoredMtime = false;
    const read = withStableRepoLocalStore(store, async (run) => {
      const before = fs.statSync(refsHeads, { bigint: true });
      fs.writeFileSync(path.join(refsHeads, "planted"), `${commit}\n`);
      const listed = (await run(["for-each-ref", "--format=%(refname)"])).stdout;
      fs.rmSync(path.join(refsHeads, "planted"));
      // Node's utimes rounds to microseconds; restore the exact nanoseconds.
      const restored = spawnSync("python3", [
        "-c", "import os, sys; os.utime(sys.argv[1], ns=(int(sys.argv[2]), int(sys.argv[3])))",
        refsHeads, String(before.atimeNs), String(before.mtimeNs),
      ]);
      if (restored.status !== 0) throw new Error(`restoring mtime failed: ${String(restored.stderr)}`);
      restoredMtime = fs.statSync(refsHeads, { bigint: true }).mtimeNs === before.mtimeNs;
      return listed;
    }, { env: ambient, trustedRoot });

    // Only the ctime, which utimes cannot reset, still records the change.
    await expect(read).rejects.toThrow(RepoLocalStoreChangedError);
    expect(restoredMtime).toBe(true);
  });

  it("refuses a result when a parent directory was swapped for a symlink and restored during the read", async () => {
    const commit = writeCommit();
    must(ambientGit(["update-ref", "refs/heads/main", commit]));
    const graft = trustedRoot;
    const decoy = path.join(outside, "decoy");
    fs.mkdirSync(decoy);
    must(spawn(["init", "--bare", "--quiet", path.join(decoy, "store.git")]));
    must(spawn([`--git-dir=${path.join(decoy, "store.git")}`, "update-ref", "refs/heads/leaked", writeBlobCommit(decoy)]));

    let seenDuringRead = "";
    const read = withStableRepoLocalStore(store, async (run) => {
      fs.renameSync(graft, path.join(repo, ".graft-away"));
      fs.symlinkSync(decoy, graft);
      seenDuringRead = (await run(["for-each-ref", "--format=%(refname)"])).stdout.trim();
      fs.rmSync(graft);
      fs.renameSync(path.join(repo, ".graft-away"), graft);
      return seenDuringRead;
    }, { env: ambient, trustedRoot: repo });

    await expect(read).rejects.toThrow(RepoLocalStoreChangedError);
    // Calibration: Git read the decoy store through the swapped parent.
    expect(seenDuringRead).toBe("refs/heads/leaked");
  });

  it("refuses a store reached through a symlinked directory below the trusted root", async () => {
    fs.renameSync(trustedRoot, path.join(outside, "real-graft"));
    fs.symlinkSync(path.join(outside, "real-graft"), trustedRoot);
    const read = withStableRepoLocalStore(store, () => Promise.resolve("read"), { env: ambient, trustedRoot: repo });
    expect(await refusalReasons(read)).toEqual([".graft is a symlink"]);
  });

  it("refuses a store outside the trusted root", async () => {
    const read = withStableRepoLocalStore(store, () => Promise.resolve("read"), { env: ambient, trustedRoot: outside });
    expect(await refusalReasons(read)).toEqual(["the store is not below the trusted root"]);
  });

  it("does not run Git until the clock has passed the newest store timestamp by the granularity bound", async () => {
    writeCommit();
    const newest = latestStampNs(store);
    let now = newest - 500_000_000n;
    const sleeps: number[] = [];
    const clock = {
      nowNs: (): bigint => now,
      sleep: (ms: number): Promise<void> => {
        sleeps.push(ms);
        now += BigInt(ms) * 1_000_000n;
        return Promise.resolve();
      },
    };
    let ranAt = 0n;
    await withStableRepoLocalStore(store, async (run) => {
      ranAt = now;
      return (await run(["rev-parse", "--git-dir"])).status;
    }, { env: ambient, trustedRoot, clock });
    expect(sleeps.length).toBeGreaterThan(0);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(2_000);
    expect(ranAt > newest + 1_000_000_000n).toBe(true);

    // Control: a clock already past the bound does not wait.
    sleeps.length = 0;
    now = newest + 5_000_000_000n;
    await withStableRepoLocalStore(store, () => Promise.resolve(0), { env: ambient, trustedRoot, clock });
    expect(sleeps).toEqual([]);
  });

  it("caps each sleep at two seconds when the newest timestamp is just inside the future tolerance", async () => {
    writeCommit();
    const newest = latestStampNs(store);
    let now = newest - 1_000_000_000n;
    const sleeps: number[] = [];
    const clock = {
      nowNs: (): bigint => now,
      sleep: (ms: number): Promise<void> => {
        sleeps.push(ms);
        now += BigInt(ms) * 1_000_000n;
        return Promise.resolve();
      },
    };
    await expect(withStableRepoLocalStore(store, () => Promise.resolve("read"), { env: ambient, trustedRoot, clock }))
      .resolves.toBe("read");
    expect(Math.max(...sleeps)).toBe(2_000);
  });

  it("refuses rather than waits forever when the clock does not advance", async () => {
    writeCommit();
    const frozen = latestStampNs(store);
    const sleeps: number[] = [];
    const clock = {
      nowNs: (): bigint => frozen,
      sleep: (ms: number): Promise<void> => { sleeps.push(ms); return Promise.resolve(); },
    };
    const read = withStableRepoLocalStore(store, () => Promise.resolve("read"), { env: ambient, trustedRoot, clock });
    expect(await refusalReasons(read)).toEqual(["the timestamp wait exceeded its bound"]);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(4_000);
  });

  it("refuses a store with a timestamp in the future instead of waiting for it", async () => {
    fs.utimesSync(path.join(store, "HEAD"), new Date("2099-01-01T00:00:00Z"), new Date("2099-01-01T00:00:00Z"));
    const sleeps: number[] = [];
    let now = BigInt(Date.now()) * 1_000_000n;
    const clock = {
      nowNs: (): bigint => now,
      sleep: (ms: number): Promise<void> => {
        sleeps.push(ms);
        now += BigInt(ms) * 1_000_000n;
        return Promise.resolve();
      },
    };
    const read = withStableRepoLocalStore(store, () => Promise.resolve("read"), { env: ambient, trustedRoot, clock });
    expect(await refusalReasons(read)).toEqual(["a store timestamp is in the future"]);
    expect(sleeps).toEqual([]);
  });

  it("refuses a trusted root that is a symlink", async () => {
    const link = path.join(repo, "graft-link");
    fs.symlinkSync(trustedRoot, link);
    const read = withStableRepoLocalStore(
      path.join(link, "store.git"),
      () => Promise.resolve("read"),
      { env: ambient, trustedRoot: link },
    );
    expect(await refusalReasons(read)).toEqual(["the trusted root is a symlink"]);
  });

  it("refuses a result when the trusted root was swapped for a symlink and restored during the read", async () => {
    must(ambientGit(["update-ref", "refs/heads/main", writeCommit()]));
    const decoyRoot = path.join(outside, "decoy-repo");
    fs.mkdirSync(decoyRoot, { recursive: true });
    must(spawn(["init", "--bare", "--quiet", path.join(decoyRoot, "store.git")]));
    must(spawn([
      `--git-dir=${path.join(decoyRoot, "store.git")}`, "update-ref", "refs/heads/leaked",
      writeBlobCommit(decoyRoot),
    ]));
    const away = path.join(repo, ".graft-away");

    let seenDuringRead = "";
    const read = withStableRepoLocalStore(store, async (run) => {
      fs.renameSync(trustedRoot, away);
      fs.symlinkSync(decoyRoot, trustedRoot);
      seenDuringRead = (await run(["for-each-ref", "--format=%(refname)"])).stdout.trim();
      fs.rmSync(trustedRoot);
      fs.renameSync(away, trustedRoot);
      return seenDuringRead;
    }, { env: ambient, trustedRoot });

    await expect(read).rejects.toThrow(RepoLocalStoreChangedError);
    // Calibration: Git read the decoy store through the swapped root.
    expect(seenDuringRead).toBe("refs/heads/leaked");
  });

  it("returns the result when the store did not change during the read", async () => {
    const commit = writeCommit();
    must(ambientGit(["update-ref", "refs/heads/main", commit]));
    const value = await withStableRepoLocalStore(
      store,
      async (run) => (await run(["rev-parse", "refs/heads/main"])).stdout.trim(),
      { env: ambient, trustedRoot },
    );
    expect(value).toBe(commit);
  });
});

describe("refs as hostile input", () => {
  it("lists refs with their object IDs within the ref bound", async () => {
    const commit = writeCommit();
    must(ambientGit(["update-ref", "refs/heads/main", commit]));
    must(ambientGit(["update-ref", "refs/graft/history", commit]));
    expect(await listStoreRefs(store, { env: ambient, trustedRoot })).toEqual([
      { name: "refs/graft/history", oid: commit },
      { name: "refs/heads/main", oid: commit },
    ]);
  });

  it("refuses a store with more refs than the bound", async () => {
    const commit = writeCommit();
    const lines = Array.from({ length: 11 }, (_, i) => `${commit} refs/heads/r${String(i)}\n`).join("");
    fs.writeFileSync(path.join(store, "packed-refs"), lines);
    await expect(listStoreRefs(store, { env: ambient, trustedRoot, maxRefs: 10 })).rejects.toThrow(RepoLocalReadRefusedError);
    await expect(listStoreRefs(store, { env: ambient, trustedRoot, maxRefs: 11 })).resolves.toHaveLength(11);
  });
});

describe("objects as hostile input", () => {
  it("reads an object of the expected type within the size bound", async () => {
    const blob = writeBlob("manifest\n");
    expect(await readStoreObject(store, blob, "blob", { env: ambient, trustedRoot })).toBe("manifest\n");
  });

  it("refuses an object larger than the bound before reading its content", async () => {
    const blob = writeBlob("x".repeat(4096));
    expect(must(ambientGit(["cat-file", "-s", blob]))).toBe("4096");
    // The header check refuses it; the output bound (a separate code) is not reached.
    expect(await readRefusal(readStoreObject(store, blob, "blob", { env: ambient, trustedRoot, maxBytes: 1024 }))).toBe("too-large");
  });

  it("refuses an object whose header understates its size at the output bound", async () => {
    const content = Buffer.from("x".repeat(4096));
    const raw = Buffer.concat([Buffer.from("blob 5\0"), content]);
    const oid = createHash("sha1").update(raw).digest("hex");
    const fanout = path.join(store, "objects", oid.slice(0, 2));
    fs.mkdirSync(fanout, { recursive: true });
    fs.writeFileSync(path.join(fanout, oid.slice(2)), zlib.deflateSync(raw));

    // Calibration: Git trusts the header for the size and still emits all of the content.
    expect(must(ambientGit(["cat-file", "-s", oid]))).toBe("5");
    expect(ambientGit(["cat-file", "blob", oid]).stdout).toHaveLength(4096);
    expect(await readRefusal(readStoreObject(store, oid, "blob", { env: ambient, trustedRoot, maxBytes: 1024 })))
      .toBe("output-exceeded");
  });

  it("refuses an object of a different type than expected", async () => {
    const commit = writeCommit();
    expect(await readRefusal(readStoreObject(store, commit, "blob", { env: ambient, trustedRoot }))).toBe("wrong-type");
  });

  it.each(["HEAD", "refs/heads/main", "--batch-all-objects", "abc", "G".repeat(40), `${"a".repeat(40)}\n`])(
    "refuses %j as an object ID",
    async (oid) => {
      must(ambientGit(["update-ref", "refs/heads/main", writeCommit()]));
      // Refused by the ID check itself, not by Git failing to resolve it.
      expect(await readRefusal(readStoreObject(store, oid, "commit", { env: ambient, trustedRoot }))).toBe("invalid-object-id");
    },
  );
});

describe("trees as hostile input", () => {
  it.each(["..", ".", ".git", ".GIT", ".Git", "a\\b", ".git. ", ".g\u200cit", "GIT~1", ".git::$INDEX_ALLOCATION", ".git . ::$DATA"])("refuses a tree entry named %j", async (name) => {
    const blob = writeBlob("x\n");
    const tree = mktree(`100644 blob ${blob}\tok\n100644 blob ${blob}\t${name}\n`);
    // Calibration: Git stores and lists the name as given.
    expect(must(ambientGit(["ls-tree", "-z", "--name-only", tree])).split("\0")).toContain(name);
    await expect(readStoreTree(store, tree, { env: ambient, trustedRoot })).rejects.toThrow(RepoLocalReadRefusedError);
  });

  it("reads a tree of safe entries", async () => {
    const blob = writeBlob("x\n");
    const tree = mktree(`100644 blob ${blob}\ta.txt\n100755 blob ${blob}\trun\n`);
    expect(await readStoreTree(store, tree, { env: ambient, trustedRoot })).toEqual([
      { name: "a.txt", mode: "100644", type: "blob", oid: blob },
      { name: "run", mode: "100755", type: "blob", oid: blob },
    ]);
  });

  it("refuses a tree with more entries than the bound", async () => {
    const blob = writeBlob("x\n");
    const lines = Array.from({ length: 6 }, (_, i) => `100644 blob ${blob}\tf${String(i)}\n`).join("");
    const tree = mktree(lines);
    await expect(readStoreTree(store, tree, { env: ambient, trustedRoot, maxEntries: 5 })).rejects.toThrow(RepoLocalReadRefusedError);
  });

  it("walks nested trees with paths, and stops at the depth and entry bounds", async () => {
    const blob = writeBlob("x\n");
    let tree = mktree(`100644 blob ${blob}\tleaf\n`);
    for (const dir of ["c", "b", "a"]) tree = mktree(`040000 tree ${tree}\t${dir}\n`);

    const walked = await walkStoreTree(store, tree, { env: ambient, trustedRoot });
    expect(walked.map((entry) => entry.path)).toEqual(["a", "a/b", "a/b/c", "a/b/c/leaf"]);
    await expect(walkStoreTree(store, tree, { env: ambient, trustedRoot, maxDepth: 3 })).rejects.toThrow(RepoLocalReadRefusedError);
    await expect(walkStoreTree(store, tree, { env: ambient, trustedRoot, maxDepth: 4 })).resolves.toHaveLength(4);
    await expect(walkStoreTree(store, tree, { env: ambient, trustedRoot, maxEntries: 3 })).rejects.toThrow(RepoLocalReadRefusedError);
  });
});

describe("tree entry name validation", () => {
  // Exhaustive over every string of length 0..4 drawn from an alphabet that
  // holds each character class the rule distinguishes. Oracle: an accepted
  // name joined to a root stays one level below that root, and is not `.git`
  // in any case.
  const alphabet = [".", "/", "\\", "a", "g", "G", "i", "t", "\0", "\n", "\x7f"];

  function* names(maxLength: number): Generator<string> {
    let frontier = [""];
    yield "";
    for (let length = 1; length <= maxLength; length++) {
      const next: string[] = [];
      for (const prefix of frontier) for (const char of alphabet) next.push(prefix + char);
      yield* next;
      frontier = next;
    }
  }

  it("accepts only names that stay one component below the root and are not .git", () => {
    const rootDir = path.posix.join("/", "root");
    let accepted = 0;
    let checked = 0;
    for (const name of names(4)) {
      checked++;
      if (!isSafeTreeEntryName(name)) continue;
      accepted++;
      const joined = path.posix.join(rootDir, name);
      expect(path.posix.dirname(joined)).toBe(rootDir);
      expect(path.win32.basename(name)).toBe(name);
      expect(name.toLowerCase()).not.toBe(".git");
      expect(Array.from({ length: name.length }, (_, i) => name.charCodeAt(i)).some((code) => code < 0x20 || code === 0x7f)).toBe(false);
    }
    // Witness counts: the universal was traversed and was not vacuous.
    expect(checked).toBe(1 + 11 + 121 + 1331 + 14641);
    expect(accepted).toBeGreaterThan(1000);
    expect(isSafeTreeEntryName("gita")).toBe(true);
  });
});
