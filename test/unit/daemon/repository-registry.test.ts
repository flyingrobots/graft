import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  RegistryCorruptError,
  RegistryNamespaceCollisionError,
  RepositoryRegistry,
} from "../../../src/daemon/repository-registry.js";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

describe("RepositoryRegistry", () => {
  let root: string;
  let stateDir: string;

  function makeRepo(name: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "commit", "-q", "--allow-empty", "-m", "init");
    return dir;
  }

  async function runWorker(target: string): Promise<string> {
    const { spawn } = await import("node:child_process");
    const scriptFile = path.join(root, "worker.mts");
    fs.writeFileSync(scriptFile, `
      import { RepositoryRegistry } from ${JSON.stringify(path.resolve("src/daemon/repository-registry.ts"))};
      const r = new RepositoryRegistry({ stateDir: process.argv[2] });
      console.log(r.register(process.argv[3]).namespace);
    `);
    const tsx = path.resolve("node_modules/.bin/tsx");
    return new Promise((resolve, reject) => {
      const child = spawn(tsx, [scriptFile, stateDir, target], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
      child.on("exit", (code) => {
        if (code === 0) resolve(out.trim());
        else reject(new Error(`exit ${String(code)}`));
      });
    });
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-reg-")));
    stateDir = path.join(root, "state");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("registers a repository and looks it up", () => {
    const repo = makeRepo("a");
    const registry = new RepositoryRegistry({ stateDir });
    expect(registry.lookup(repo)).toBeNull();
    const entry = registry.register(repo);
    expect(registry.lookup(repo)?.namespace).toBe(entry.namespace);
    expect(registry.register(repo).namespace).toBe(entry.namespace);
    expect(registry.list()).toHaveLength(1);
  });

  it("persists across registry instances", () => {
    const repo = makeRepo("a");
    const first = new RepositoryRegistry({ stateDir }).register(repo);
    expect(new RepositoryRegistry({ stateDir }).lookup(repo)?.namespace).toBe(first.namespace);
  });

  it("resolves a symlink alias and a subdirectory to the same namespace", () => {
    const repo = makeRepo("a");
    const alias = path.join(root, "alias");
    fs.symlinkSync(repo, alias);
    fs.mkdirSync(path.join(repo, "sub"));
    const registry = new RepositoryRegistry({ stateDir });
    const entry = registry.register(repo);
    expect(registry.register(alias).namespace).toBe(entry.namespace);
    expect(registry.lookup(path.join(alias, "sub"))?.namespace).toBe(entry.namespace);
    expect(registry.list()).toHaveLength(1);
  });

  const caseInsensitive = ((): boolean => {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), "graft-Case-"));
    try {
      return fs.existsSync(probe.replace("graft-Case-", "graft-case-"));
    } finally {
      fs.rmSync(probe, { recursive: true, force: true });
    }
  })();

  it.skipIf(!caseInsensitive)("resolves a differently cased path on a case-insensitive file system", () => {
    const repo = makeRepo("CaseRepo");
    const swapped = path.join(root, "caserepo");
    const registry = new RepositoryRegistry({ stateDir });
    expect(registry.register(swapped).namespace).toBe(registry.register(repo).namespace);
    expect(registry.list()).toHaveLength(1);
  });

  it("maps a linked worktree to its repository's namespace", () => {
    const repo = makeRepo("a");
    const wt = path.join(root, "wt");
    git(repo, "worktree", "add", "-q", wt, "-b", "side");
    const registry = new RepositoryRegistry({ stateDir });
    const entry = registry.register(repo);
    expect(registry.register(wt).namespace).toBe(entry.namespace);
    expect(registry.lookup(wt)?.namespace).toBe(entry.namespace);
    expect(registry.list()).toHaveLength(1);
  });

  it("keeps the namespace when the repository is relocated", () => {
    const repo = makeRepo("a");
    const registry = new RepositoryRegistry({ stateDir });
    const entry = registry.register(repo);
    const moved = path.join(root, "moved");
    fs.renameSync(repo, moved);
    const after = registry.register(moved);
    expect(after.namespace).toBe(entry.namespace);
    expect(registry.lookup(moved)?.namespace).toBe(entry.namespace);
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]?.commonDir).toBe(path.join(moved, ".git"));
  });

  it("gives independent clones separate namespaces", () => {
    const repo = makeRepo("a");
    const clone = path.join(root, "clone");
    git(root, "clone", "-q", repo, clone);
    const registry = new RepositoryRegistry({ stateDir });
    const a = registry.register(repo);
    const b = registry.register(clone);
    expect(b.namespace).not.toBe(a.namespace);
    expect(registry.list()).toHaveLength(2);
  });

  it("refuses a copied repository instead of sharing its namespace", () => {
    const repo = makeRepo("a");
    const registry = new RepositoryRegistry({ stateDir });
    registry.register(repo);
    const copy = path.join(root, "copy");
    fs.cpSync(repo, copy, { recursive: true });
    expect(() => registry.register(copy)).toThrow(RegistryNamespaceCollisionError);
    expect(registry.list()).toHaveLength(1);
  });

  it("lookup refuses a copied repository the same way register does", () => {
    const repo = makeRepo("a");
    const registry = new RepositoryRegistry({ stateDir });
    registry.register(repo);
    const copy = path.join(root, "copy");
    fs.cpSync(repo, copy, { recursive: true });
    expect(() => registry.lookup(copy)).toThrow(RegistryNamespaceCollisionError);
    expect(registry.lookup(repo)).not.toBeNull();
  });

  it("replaces the entry and reports it when a repository is re-created at the same path with a new id", () => {
    const repo = makeRepo("a");
    const replaced: string[] = [];
    const registry = new RepositoryRegistry({
      stateDir,
      onReplace: (oldEntry, newEntry) => replaced.push(`${oldEntry.namespace}>${newEntry.namespace}`),
    });
    const first = registry.register(repo);
    fs.rmSync(repo, { recursive: true, force: true });
    makeRepo("a");
    const second = registry.register(repo);
    expect(second.namespace).not.toBe(first.namespace);
    expect(registry.list()).toEqual([second]);
    expect(registry.lookup(repo)?.namespace).toBe(second.namespace);
    expect(replaced).toEqual([`${first.namespace}>${second.namespace}`]);
  });

  it.each([
    ["a namespace that is not derived from the id", (e: Record<string, unknown>) => ({ ...e, namespace: "../x" })],
    ["a relative commonDir", (e: Record<string, unknown>) => ({ ...e, commonDir: "rel/.git" })],
    ["an unknown format", () => null],
  ])("fails closed on %s", (_name, mutate) => {
    const repo = makeRepo("a");
    const registry = new RepositoryRegistry({ stateDir });
    const entry = registry.register(repo);
    const file = path.join(stateDir, "repository-registry.json");
    const doc = mutate(entry as unknown as Record<string, unknown>) === null
      ? { format: "other/1", entries: [] }
      : { format: "graft.repository-registry/1", entries: [mutate(entry as unknown as Record<string, unknown>)] };
    fs.writeFileSync(file, JSON.stringify(doc));
    expect(() => registry.list()).toThrow(RegistryCorruptError);
  });

  it("fails closed on duplicate ids and a malformed id file", () => {
    const repo = makeRepo("a");
    const registry = new RepositoryRegistry({ stateDir });
    const entry = registry.register(repo);
    const file = path.join(stateDir, "repository-registry.json");
    fs.writeFileSync(file, JSON.stringify({ format: "graft.repository-registry/1", entries: [entry, entry] }));
    expect(() => registry.list()).toThrow(RegistryCorruptError);
    fs.writeFileSync(path.join(repo, ".git", "graft-registration-id"), "not-a-uuid\n");
    expect(() => registry.lookup(repo)).toThrow(RegistryCorruptError);
  });

  it("leaves no temp file behind when a write fails", () => {
    const repo = makeRepo("a");
    const registry = new RepositoryRegistry({ stateDir });
    registry.register(repo);
    const file = path.join(stateDir, "repository-registry.json");
    fs.rmSync(file);
    fs.mkdirSync(file); // rename onto a directory fails
    expect(() => registry.register(repo)).toThrow();
    expect(fs.readdirSync(stateDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("takes over a stale lock whose holder is dead", async () => {
    const repo = makeRepo("a");
    fs.mkdirSync(stateDir, { recursive: true });
    const { spawnSync } = await import("node:child_process");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    fs.writeFileSync(path.join(stateDir, "repository-registry.lock"), String(dead.pid));
    const started = Date.now();
    const entry = new RepositoryRegistry({ stateDir }).register(repo);
    expect(entry.namespace).toMatch(/^ns-/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("does not take over a fresh lock held by a live process", () => {
    const repo = makeRepo("a");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "repository-registry.lock"), String(process.pid));
    const registry = new RepositoryRegistry({ stateDir, lockWaitMs: 300 });
    expect(() => registry.register(repo)).toThrow(/Timed out/);
    expect(fs.existsSync(path.join(stateDir, "repository-registry.lock"))).toBe(true);
  });

  it("takes over an old lock from a live process once it exceeds the bound", () => {
    const repo = makeRepo("a");
    fs.mkdirSync(stateDir, { recursive: true });
    const lock = path.join(stateDir, "repository-registry.lock");
    fs.writeFileSync(lock, String(process.pid));
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(lock, old, old);
    expect(new RepositoryRegistry({ stateDir }).register(repo).namespace).toMatch(/^ns-/);
  });

  it("serializes concurrent takeover of one stale lock", async () => {
    const repos = ["a", "b", "c", "d", "e", "f"].map(makeRepo);
    fs.mkdirSync(stateDir, { recursive: true });
    const { spawnSync } = await import("node:child_process");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    fs.writeFileSync(path.join(stateDir, "repository-registry.lock"), String(dead.pid));
    const results = await Promise.all(repos.map((r) => runWorker(r)));
    expect(new Set(results).size).toBe(repos.length);
    expect(new RepositoryRegistry({ stateDir }).list()).toHaveLength(repos.length);
  }, 60_000);

  it("never vacates the lock path and admits no third writer while a stale lock is mid-takeover", async () => {
    const repoA = makeRepo("a");
    const repoB = makeRepo("b");
    fs.mkdirSync(stateDir, { recursive: true });
    const lock = path.join(stateDir, "repository-registry.lock");
    fs.writeFileSync(lock, "dead-owner", { mode: 0o600 });
    fs.utimesSync(lock, new Date(0), new Date(0));
    const observations: { vacant: boolean; thirdOutcome: string }[] = [];
    let ran = false;
    const taker = new RepositoryRegistry({
      stateDir,
      lockHooks: {
        afterClaim: async () => {
          if (ran) return;
          ran = true;
          const vacant = !fs.existsSync(lock);
          const third = new RepositoryRegistry({ stateDir, lockWaitMs: 100 });
          let thirdOutcome = "acquired";
          try {
            await third.register(repoB);
          } catch (error) {
            thirdOutcome = error instanceof Error ? error.message : "other";
          }
          observations.push({ vacant, thirdOutcome });
        },
      },
    });
    await taker.register(repoA);
    expect(observations).toHaveLength(1);
    expect(observations[0]?.vacant).toBe(false);
    expect(observations[0]?.thirdOutcome).toMatch(/lock/iu);
    expect(taker.list().map((e) => e.commonDir)).toEqual([path.join(repoA, ".git")]);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("fails closed on a corrupt registry and leaves it untouched", () => {
    const repo = makeRepo("a");
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, "repository-registry.json");
    fs.writeFileSync(file, "{not json");
    const registry = new RepositoryRegistry({ stateDir });
    expect(() => registry.register(repo)).toThrow(RegistryCorruptError);
    expect(() => registry.lookup(repo)).toThrow(RegistryCorruptError);
    expect(fs.readFileSync(file, "utf-8")).toBe("{not json");
  });

  it("refuses a path that is not inside a repository", () => {
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain);
    expect(() => new RepositoryRegistry({ stateDir }).register(plain)).toThrow();
  });

  it("never yields two namespaces for one repository or loses a registration under concurrency", async () => {
    const repo = makeRepo("a");
    const alias = path.join(root, "alias");
    fs.symlinkSync(repo, alias);
    const others = ["b", "c", "d", "e", "f", "g", "h", "i"].map(makeRepo);
    const results = await Promise.all([repo, alias, repo, alias, ...others].map(runWorker));
    expect(new Set(results.slice(0, 4)).size).toBe(1);
    expect(new Set(results).size).toBe(1 + others.length);
    expect(new RepositoryRegistry({ stateDir }).list()).toHaveLength(1 + others.length);
  }, 60_000);
});
