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

  it("resolves a differently cased path on a case-insensitive file system", () => {
    const repo = makeRepo("CaseRepo");
    const swapped = path.join(root, "caserepo");
    if (!fs.existsSync(swapped)) return; // case-sensitive file system: nothing to alias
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
    const script = `
      import { RepositoryRegistry } from ${JSON.stringify(path.resolve("src/daemon/repository-registry.ts"))};
      const r = new RepositoryRegistry({ stateDir: process.argv[2] });
      console.log(r.register(process.argv[3]).namespace);
    `;
    const scriptFile = path.join(root, "worker.mts");
    fs.writeFileSync(scriptFile, script);
    const { spawn } = await import("node:child_process");
    const tsx = path.resolve("node_modules/.bin/tsx");
    const run = (target: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = spawn(tsx, [scriptFile, stateDir, target], { stdio: ["ignore", "pipe", "inherit"] });
        let out = "";
        child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
        child.on("exit", (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(`exit ${String(code)}`));
        });
      });
    const results = await Promise.all([repo, alias, repo, alias, ...others].map(run));
    expect(new Set(results.slice(0, 4)).size).toBe(1);
    expect(new Set(results).size).toBe(1 + others.length);
    expect(new RepositoryRegistry({ stateDir }).list()).toHaveLength(1 + others.length);
  }, 60_000);
});
