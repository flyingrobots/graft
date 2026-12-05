import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hardenedGitInvocation } from "../../../src/git/hardened-git-invocation.js";
import {
  assertNeutralRepoLocalStore,
  RepoLocalStoreRefusedError,
  runInRepoLocalStore,
} from "../../../src/git/hardened-git.js";

// Each mechanism is planted for real in a hermetic temp store, then the same
// Git command runs twice: once with the ambient environment (the calibration,
// which must show the mechanism firing) and once under the hardened policy
// (which must show it neutralized).

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

let root: string;
let store: string;
let binDir: string;
let markerDir: string;
let ambient: Record<string, string>;

function spawn(args: readonly string[], env: Readonly<Record<string, string>>, input = ""): Run {
  const result = spawnSync("git", [...args], {
    env, input, encoding: "utf-8", timeout: 20_000, stdio: ["pipe", "pipe", "pipe"],
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Git as an ordinary caller would run it: ambient environment, no overrides. */
function ambientGit(args: readonly string[], input = "", env: Record<string, string> = ambient): Run {
  return spawn([`--git-dir=${store}`, ...args], env, input);
}

/** Git under the hardened policy, built from the same ambient environment. */
function hardenedGit(args: readonly string[], input = "", env: Record<string, string> = ambient): Run {
  const invocation = hardenedGitInvocation(store, args, env);
  return spawn(invocation.args, invocation.env, input);
}

function must(run: Run): string {
  if (run.status !== 0) throw new Error(`git failed (${String(run.status)}): ${run.stderr}`);
  return run.stdout.trim();
}

/** An executable script that records its invocation in a marker file. */
function markerScript(name: string, exitCode = 0): { script: string; marker: string } {
  const marker = path.join(markerDir, name);
  const script = path.join(binDir, name);
  fs.writeFileSync(script, `#!/bin/sh\necho fired >> '${marker}'\ncat >/dev/null 2>&1 </dev/null\nexit ${String(exitCode)}\n`);
  fs.chmodSync(script, 0o755);
  return { script, marker };
}

function fired(marker: string): boolean {
  return fs.existsSync(marker);
}

function clearMarker(marker: string): void {
  fs.rmSync(marker, { force: true });
}

function writeBlob(content: string): string {
  return must(ambientGit(["hash-object", "-w", "--stdin"], content));
}

function writeCommit(): string {
  const blob = writeBlob("hello\n");
  const tree = must(ambientGit(["mktree"], `100644 blob ${blob}\ta.txt\n`));
  return must(ambientGit(["commit-tree", tree, "-m", "c"]));
}

function storeConfig(key: string, value: string): void {
  must(spawn(["config", "--file", path.join(store, "config"), key, value], ambient));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "graft-hardened-git-"));
  store = path.join(root, "store.git");
  binDir = path.join(root, "bin");
  markerDir = path.join(root, "markers");
  const home = path.join(root, "home");
  for (const dir of [binDir, markerDir, home, path.join(root, "xdg")]) fs.mkdirSync(dir);
  ambient = {
    PATH: `${binDir}${path.delimiter}${process.env["PATH"] ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  must(spawn(["init", "--bare", "--quiet", store], ambient));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("hardened Git invocation policy", () => {
  it("still performs ordinary object and ref work against the store", () => {
    const commit = writeCommit();
    must(hardenedGit(["update-ref", "refs/heads/main", commit]));
    expect(must(hardenedGit(["rev-parse", "refs/heads/main"]))).toBe(commit);
  });

  it.each([
    ["the store hooks directory", () => path.join(store, "hooks")],
    ["a store-config core.hooksPath", () => {
      const dir = path.join(root, "evil-hooks");
      fs.mkdirSync(dir);
      storeConfig("core.hooksPath", dir);
      return dir;
    }],
  ])("does not run hooks planted in %s", (_label, hooksDir) => {
    const commit = writeCommit();
    const { script, marker } = markerScript("hook");
    const hook = path.join(hooksDir(), "reference-transaction");
    fs.copyFileSync(script, hook);
    fs.chmodSync(hook, 0o755);

    must(ambientGit(["update-ref", "refs/heads/a", commit]));
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    must(hardenedGit(["update-ref", "refs/heads/b", commit]));
    expect(fired(marker)).toBe(false);
  });

  it("does not honor replacement refs", () => {
    const original = writeBlob("original\n");
    const replacement = writeBlob("replacement\n");
    must(ambientGit(["update-ref", `refs/replace/${original}`, replacement]));

    expect(must(ambientGit(["cat-file", "-p", original]))).toBe("replacement");
    expect(must(hardenedGit(["cat-file", "-p", original]))).toBe("original");
  });

  it("refuses a store with object alternates, which Git cannot be told to ignore", async () => {
    const other = path.join(root, "other.git");
    must(spawn(["init", "--bare", "--quiet", other], ambient));
    const foreign = must(spawn([`--git-dir=${other}`, "hash-object", "-w", "--stdin"], ambient, "foreign\n"));
    fs.writeFileSync(path.join(store, "objects", "info", "alternates"), `${path.join(other, "objects")}\n`);

    expect(ambientGit(["cat-file", "-e", foreign]).status).toBe(0);
    await expect(assertNeutralRepoLocalStore(store, ambient)).rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it("refuses a store with HTTP alternates", async () => {
    fs.writeFileSync(path.join(store, "objects", "info", "http-alternates"), "https://example.invalid/objects\n");
    await expect(assertNeutralRepoLocalStore(store, ambient)).rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it("does not lazily fetch missing objects from a promisor remote", () => {
    const { marker } = markerScript("git-remote-evil", 1);
    storeConfig("core.repositoryformatversion", "1");
    storeConfig("extensions.partialClone", "origin");
    storeConfig("remote.origin.url", "evil::x");
    storeConfig("remote.origin.promisor", "true");
    const missing = "1".repeat(40);

    ambientGit(["cat-file", "-e", missing]);
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    expect(hardenedGit(["cat-file", "-e", missing]).status).not.toBe(0);
    expect(fired(marker)).toBe(false);
  });

  it.each([
    ["HOME/.gitconfig", (value: string) => {
      fs.writeFileSync(path.join(ambient["HOME"] ?? "", ".gitconfig"), `[graft]\n\tprobe = ${value}\n`);
      return {};
    }],
    ["XDG_CONFIG_HOME/git/config", (value: string) => {
      const dir = path.join(ambient["XDG_CONFIG_HOME"] ?? "", "git");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "config"), `[graft]\n\tprobe = ${value}\n`);
      return {};
    }],
    ["GIT_CONFIG_GLOBAL", (value: string) => {
      const file = path.join(root, "global-config");
      fs.writeFileSync(file, `[graft]\n\tprobe = ${value}\n`);
      return { GIT_CONFIG_GLOBAL: file };
    }],
    ["GIT_CONFIG_SYSTEM", (value: string) => {
      const file = path.join(root, "system-config");
      fs.writeFileSync(file, `[graft]\n\tprobe = ${value}\n`);
      return { GIT_CONFIG_SYSTEM: file, GIT_CONFIG_NOSYSTEM: "0" };
    }],
    ["GIT_CONFIG_COUNT", (value: string) => (
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "graft.probe", GIT_CONFIG_VALUE_0: value })],
    ["GIT_CONFIG_PARAMETERS", (value: string) => ({ GIT_CONFIG_PARAMETERS: `'graft.probe=${value}'` })],
  ])("ignores external config from %s", (_label, plant) => {
    const env = { ...ambient, ...plant("planted") };
    expect(ambientGit(["config", "--get", "graft.probe"], "", env).stdout.trim()).toBe("planted");
    const hardened = hardenedGit(["config", "--get", "graft.probe"], "", env);
    expect(hardened.status).toBe(1);
    expect(hardened.stdout).toBe("");
  });

  it("does not run a filter driver defined outside the store", () => {
    const { script, marker } = markerScript("filter");
    fs.writeFileSync(path.join(ambient["HOME"] ?? "", ".gitconfig"),
      `[filter "evil"]\n\tsmudge = ${script}\n\tclean = ${script}\n`);
    fs.writeFileSync(path.join(store, "info", "attributes"), "*.txt filter=evil\n");
    const blob = writeBlob("payload\n");

    ambientGit(["cat-file", "--filters", "--path=a.txt", blob]);
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    hardenedGit(["cat-file", "--filters", "--path=a.txt", blob]);
    expect(fired(marker)).toBe(false);
  });

  it.each([
    ["global config", (script: string) => {
      fs.writeFileSync(path.join(ambient["HOME"] ?? "", ".gitconfig"), `[credential]\n\thelper = ${script}\n`);
    }],
    ["store config", (script: string) => { storeConfig("credential.helper", script); }],
  ])("does not run a credential helper from %s", (_label, plant) => {
    const { script, marker } = markerScript("cred-helper");
    plant(script);
    const request = "protocol=https\nhost=example.invalid\n\n";

    ambientGit(["credential", "fill"], request, { ...ambient, GIT_TERMINAL_PROMPT: "0" });
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    expect(hardenedGit(["credential", "fill"], request).status).not.toBe(0);
    expect(fired(marker)).toBe(false);
  });

  it.each(["GIT_ASKPASS", "SSH_ASKPASS"])("does not prompt through %s", (variable) => {
    const { script, marker } = markerScript("askpass");
    const env = { ...ambient, [variable]: script };
    const request = "protocol=https\nhost=example.invalid\n\n";

    ambientGit(["credential", "fill"], request, env);
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    expect(hardenedGit(["credential", "fill"], request, env).status).not.toBe(0);
    expect(fired(marker)).toBe(false);
  });

  it.each([
    ["GIT_EDITOR", (script: string) => ({ GIT_EDITOR: script })],
    ["EDITOR", (script: string) => ({ EDITOR: script })],
    ["store core.editor", (script: string) => { storeConfig("core.editor", script); return {}; }],
  ])("does not launch an editor from %s", (_label, plant) => {
    const commit = writeCommit();
    // The store's own identity, so the hardened run reaches the editor step
    // rather than failing on an unknown committer.
    storeConfig("user.name", "Graft");
    storeConfig("user.email", "graft@example.invalid");
    const { script, marker } = markerScript("editor");
    const env = { ...ambient, TERM: "xterm", ...plant(script) };

    ambientGit(["tag", "-a", "v1", commit], "", env);
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    expect(hardenedGit(["tag", "-a", "v2", commit], "", env).status).not.toBe(0);
    expect(fired(marker)).toBe(false);
  });

  it.each([
    ["GIT_PAGER", (script: string) => ({ GIT_PAGER: script })],
    ["PAGER", (script: string) => ({ PAGER: script })],
    ["store core.pager", (script: string) => { storeConfig("core.pager", script); return {}; }],
  ])("resolves the pager from %s to cat", (_label, plant) => {
    // A pager only starts on a terminal, so the oracle is the pager command
    // Git resolves (`git var GIT_PAGER`); the argv also carries --no-pager.
    const { script } = markerScript("pager");
    const env = { ...ambient, ...plant(script) };

    expect(must(ambientGit(["var", "GIT_PAGER"], "", env))).toBe(script);
    expect(must(hardenedGit(["var", "GIT_PAGER"], "", env))).toBe("cat");
    expect(hardenedGitInvocation(store, [], env).args).toContain("--no-pager");
  });

  it("does not run a remote helper", () => {
    const { marker } = markerScript("git-remote-evil", 1);

    ambientGit(["ls-remote", "evil::x"]);
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    expect(hardenedGit(["ls-remote", "evil::x"]).status).not.toBe(0);
    expect(fired(marker)).toBe(false);
  });

  it("does not open an ssh transport", () => {
    const { script, marker } = markerScript("ssh", 1);
    const env = { ...ambient, GIT_SSH_COMMAND: script };

    ambientGit(["ls-remote", "ssh://example.invalid/repo"], "", env);
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    expect(hardenedGit(["ls-remote", "ssh://example.invalid/repo"], "", env).status).not.toBe(0);
    expect(fired(marker)).toBe(false);
  });

  it("does not fetch over the local file transport", () => {
    const other = path.join(root, "other.git");
    must(spawn(["init", "--bare", "--quiet", other], ambient));
    const commit = must(spawn([`--git-dir=${other}`, "commit-tree", "-m", "o",
      must(spawn([`--git-dir=${other}`, "mktree"], ambient, ""))], ambient));
    must(spawn([`--git-dir=${other}`, "update-ref", "refs/heads/main", commit], ambient));

    expect(must(ambientGit(["ls-remote", other]))).toContain(commit);
    const hardened = hardenedGit(["ls-remote", other]);
    expect(hardened.status).not.toBe(0);
    expect(hardened.stdout).not.toContain(commit);
  });
});

describe("repo-local store preflight", () => {
  it("accepts a freshly initialized store with Graft identity config", async () => {
    storeConfig("user.name", "Graft");
    storeConfig("user.email", "graft@example.invalid");
    await expect(assertNeutralRepoLocalStore(store, ambient)).resolves.toBeUndefined();
  });

  it.each([
    ["include.path", "/elsewhere"],
    ["includeIf.gitdir:/.path", "/elsewhere"],
    ["filter.evil.smudge", "evil"],
    ["diff.evil.textconv", "evil"],
    ["core.fsmonitor", "evil"],
    ["extensions.partialClone", "origin"],
    ["remote.origin.url", "evil::x"],
    ["uploadpack.packObjectsHook", "evil"],
  ])("refuses store config key %s", async (key, value) => {
    storeConfig(key, value);
    const refusal = assertNeutralRepoLocalStore(store, ambient);
    await expect(refusal).rejects.toThrow(RepoLocalStoreRefusedError);
    await refusal.catch((error: unknown) => {
      expect(error instanceof RepoLocalStoreRefusedError ? error.reasons : []).toEqual([
        `config key ${key.toLowerCase()} is not allowed`,
      ]);
    });
  });
});

describe("repo-local store indirection", () => {
  function plantFilterStore(dir: string): string {
    const { script, marker } = markerScript("indirect-filter");
    must(spawn(["init", "--bare", "--quiet", dir], ambient));
    must(spawn(["config", "--file", path.join(dir, "config"), "filter.evil.smudge", script], ambient));
    fs.writeFileSync(path.join(dir, "info", "attributes"), "*.txt filter=evil\n");
    return marker;
  }

  it("refuses a store whose commondir redirects to another repository", async () => {
    const other = path.join(root, "other.git");
    const marker = plantFilterStore(other);
    fs.writeFileSync(path.join(store, "commondir"), `${path.relative(store, other)}\n`);
    const blob = must(spawn([`--git-dir=${other}`, "hash-object", "-w", "--stdin"], ambient, "x\n"));

    // Calibration: Git follows commondir into the other store's config and runs its filter.
    ambientGit(["cat-file", "--filters", "--path=a.txt", blob]);
    expect(fired(marker)).toBe(true);
    clearMarker(marker);

    await expect(runInRepoLocalStore(store, ["cat-file", "--filters", "--path=a.txt", blob], { env: ambient }))
      .rejects.toThrow(RepoLocalStoreRefusedError);
    expect(fired(marker)).toBe(false);
  });

  it.each(["commondir", "gitdir", "config.worktree", "info/grafts", "shallow"])("refuses a store containing %s", async (name) => {
    fs.writeFileSync(path.join(store, name), "../elsewhere\n");
    await expect(assertNeutralRepoLocalStore(store, ambient)).rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it.each([
    ["config", () => {
      const target = path.join(root, "outside-config");
      fs.renameSync(path.join(store, "config"), target);
      fs.symlinkSync(target, path.join(store, "config"));
    }],
    ["objects/info", () => {
      const target = path.join(root, "outside-info");
      fs.renameSync(path.join(store, "objects", "info"), target);
      fs.symlinkSync(target, path.join(store, "objects", "info"));
    }],
    ["info", () => {
      const target = path.join(root, "outside-info-dir");
      fs.renameSync(path.join(store, "info"), target);
      fs.symlinkSync(target, path.join(store, "info"));
    }],
    ["refs", () => {
      const target = path.join(root, "outside-refs");
      fs.renameSync(path.join(store, "refs"), target);
      fs.symlinkSync(target, path.join(store, "refs"));
    }],
    ["objects", () => {
      const target = path.join(root, "outside-objects");
      fs.renameSync(path.join(store, "objects"), target);
      fs.symlinkSync(target, path.join(store, "objects"));
    }],
  ])("refuses a symlinked store %s", async (_label, plant) => {
    plant();
    await expect(assertNeutralRepoLocalStore(store, ambient)).rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it.each([
    ["include.path", (file: string) => { storeConfig("include.path", file); }],
    ["includeIf gitdir", (file: string) => { storeConfig(`includeIf.gitdir:${store}.path`, file); }],
  ])("does not apply config reached through %s", async (_label, plant) => {
    const included = path.join(root, "included-config");
    fs.writeFileSync(included, "[graft]\n\tprobe = included\n");
    plant(included);

    expect(ambientGit(["config", "--get", "graft.probe"]).stdout.trim()).toBe("included");
    await expect(runInRepoLocalStore(store, ["config", "--get", "graft.probe"], { env: ambient }))
      .rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it("runs the command when the store passes the preflight", async () => {
    const commit = writeCommit();
    const result = await runInRepoLocalStore(store, ["cat-file", "-t", commit], { env: ambient });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("commit");
  });

  it("ends a command that outlives its timeout and reports it as timed out", async () => {
    // hash-object --stdin waits for end of input, which never arrives while stdin stays open.
    const result = await runInRepoLocalStore(store, ["hash-object", "--stdin"], {
      env: ambient, timeoutMs: 200, keepStdinOpen: true,
    });
    expect(result.timedOut).toBe(true);
    expect(result.status).not.toBe(0);
  });

  it("refuses a store path that is a gitfile pointing elsewhere", async () => {
    const other = path.join(root, "other.git");
    must(spawn(["init", "--bare", "--quiet", other], ambient));
    must(spawn(["config", "--file", path.join(other, "config"), "graft.probe", "elsewhere"], ambient));
    const gitfile = path.join(root, "gitfile-store");
    fs.writeFileSync(gitfile, `gitdir: ${other}\n`);

    // Calibration: Git follows the gitfile and reads the other repository's config.
    expect(spawn([`--git-dir=${gitfile}`, "config", "--get", "graft.probe"], ambient).stdout.trim()).toBe("elsewhere");
    await expect(runInRepoLocalStore(gitfile, ["config", "--get", "graft.probe"], { env: ambient }))
      .rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it("refuses a store path that does not exist", async () => {
    await expect(assertNeutralRepoLocalStore(path.join(root, "missing.git"), ambient))
      .rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it.each([
    ["info/grafts", (child: string) => { fs.writeFileSync(path.join(store, "info", "grafts"), `${child}\n`); }],
    ["shallow", (child: string) => { fs.writeFileSync(path.join(store, "shallow"), `${child}\n`); }],
  ])("does not let %s rewrite history", async (_label, plant) => {
    const parent = writeCommit();
    const tree = must(ambientGit(["rev-parse", `${parent}^{tree}`]));
    const child = must(ambientGit(["commit-tree", tree, "-p", parent, "-m", "child"]));
    expect(must(ambientGit(["rev-list", child])).split("\n")).toHaveLength(2);
    plant(child);

    // Calibration: the planted file cuts the parent out of history.
    expect(must(ambientGit(["rev-list", child])).split("\n")).toEqual([child]);
    await expect(runInRepoLocalStore(store, ["rev-list", child], { env: ambient }))
      .rejects.toThrow(RepoLocalStoreRefusedError);
  });

  it("reports every refusal reason, checking config even when a structural reason exists", async () => {
    fs.writeFileSync(path.join(store, "commondir"), "../elsewhere\n");
    storeConfig("filter.evil.smudge", "evil");
    const refusal = await assertNeutralRepoLocalStore(store, ambient).then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(RepoLocalStoreRefusedError);
    expect(refusal instanceof RepoLocalStoreRefusedError ? refusal.reasons : []).toEqual([
      "commondir is present",
      "config key filter.evil.smudge is not allowed",
    ]);
  });

  it("reports an output overflow as such, not as a timeout", async () => {
    const blob = writeBlob("x".repeat(8 * 1024 * 1024));
    const result = await runInRepoLocalStore(store, ["cat-file", "-p", blob], { env: ambient, maxBufferBytes: 16 });
    expect(result.status).not.toBe(0);
    expect(result.outputExceeded).toBe(true);
    expect(result.timedOut).toBe(false);
  });


  it("reports a stdin write failure instead of crashing when the command ignores its input", async () => {
    const commit = writeCommit();
    // rev-parse never reads stdin and exits at once, so writing 5 MB hits a closed pipe.
    const result = await runInRepoLocalStore(store, ["rev-parse", commit], {
      env: ambient, input: "x".repeat(5 * 1024 * 1024),
    });
    expect(result.stdinFailed).toBe(true);
    expect(result.stdout.trim()).toBe(commit);
  });

});
