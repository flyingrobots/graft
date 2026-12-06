import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildHost, NATIVE_IDENTITY } from "../../support/echo-host/process-host.js";
import { RepositoryRegistry, type RegistryEntry } from "../../../src/daemon/repository-registry.js";
import {
  HostIdentityMismatchError,
  HostNotRunningError,
  HostOwnedError,
  HostOwnerCorruptError,
  HostSupervisor,
} from "../../../src/daemon/host-supervisor.js";

const BUILD_TIMEOUT_MS = 900_000;
const cargoMissing = spawnSync("cargo", ["--version"], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" }).status !== 0;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function until(check: () => boolean, ms = 15_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

const PROTOCOL = "graft-echo-host/1";
const identityFor = (repositoryId: string) => ({ protocol: PROTOCOL, ...NATIVE_IDENTITY, binary: `host-of-${repositoryId}` });

const hello = { protocol: "graft-echo-host/1", kind: "hello", body: { client: "graft" } } as const;
const bodyBinary = (frame: Record<string, unknown>): unknown => (frame["body"] as { binary?: unknown }).binary;

describe.skipIf(cargoMissing)("HostSupervisor (B1' T9)", () => {
  let binary: string;
  let root: string;
  let stateDir: string;
  const supervisors: HostSupervisor[] = [];

  beforeAll(() => {
    binary = buildHost(true);
  }, BUILD_TIMEOUT_MS);

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "graft-host-sup-")));
    stateDir = path.join(root, "state");
  });

  afterEach(async () => {
    for (const s of supervisors.splice(0)) await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeRepo(name: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "commit", "-q", "--allow-empty", "-m", "init");
    return dir;
  }

  function daemon(): HostSupervisor {
    const s = new HostSupervisor({
      registry: new RepositoryRegistry({ stateDir }),
      stateDir,
      binary,
      expectedIdentity: (entry: RegistryEntry) => identityFor(entry.repositoryId),
      hostArgs: (entry: RegistryEntry) => ["--identity-binary", `host-of-${entry.repositoryId}`],
    });
    supervisors.push(s);
    return s;
  }

  function ownerFile(namespace: string): string {
    return path.join(stateDir, "hosts", `${namespace}.owner`);
  }

  it("golden: start, request, stop", async () => {
    const repo = makeRepo("a");
    const d = daemon();
    const info = await d.start(repo);
    expect(info.namespace).toBe(`ns-${info.repositoryId}`);
    expect(alive(info.hostPid)).toBe(true);
    const frame = await d.request(repo, hello);
    expect(frame["stage"]).toBe("settled");
    expect(bodyBinary(frame)).toBe(`host-of-${info.repositoryId}`);
    expect(fs.existsSync(ownerFile(info.namespace))).toBe(true);
    await d.stop();
    expect(await until(() => !alive(info.hostPid))).toBe(true);
    expect(fs.existsSync(ownerFile(info.namespace))).toBe(false);
    expect(d.list()).toEqual([]);
  }, 60_000);

  it("routes each request to the host of its registration, through aliases and linked worktrees", async () => {
    const a = makeRepo("a");
    const b = makeRepo("b");
    git(a, "worktree", "add", "-q", path.join(root, "a-wt"), "-b", "side");
    fs.symlinkSync(a, path.join(root, "a-link"));
    fs.mkdirSync(path.join(a, "sub"));
    const d = daemon();
    const ia = await d.start(a);
    const ib = await d.start(b);
    expect(ia.repositoryId).not.toBe(ib.repositoryId);
    expect(ia.hostPid).not.toBe(ib.hostPid);
    for (const target of [a, path.join(root, "a-link"), path.join(root, "a-wt"), path.join(a, "sub")]) {
      expect(bodyBinary(await d.request(target, hello))).toBe(`host-of-${ia.repositoryId}`);
    }
    expect(bodyBinary(await d.request(b, hello))).toBe(`host-of-${ib.repositoryId}`);
    expect(d.list().map((h) => h.hostPid).sort()).toEqual([ia.hostPid, ib.hostPid].sort());
  }, 60_000);

  it("concurrent and aliased starts in one daemon share one host", async () => {
    const repo = makeRepo("a");
    fs.symlinkSync(repo, path.join(root, "link"));
    const d = daemon();
    const infos = await Promise.all([
      d.start(repo), d.start(path.join(root, "link")), d.start(repo), d.start(path.join(root, "link")), d.start(repo),
    ]);
    expect(new Set(infos.map((i) => i.hostPid)).size).toBe(1);
    expect(d.list()).toHaveLength(1);
  }, 60_000);

  it("a second daemon on the same repository, even through a symlink, refuses and leaves the first host serving", async () => {
    const repo = makeRepo("a");
    fs.symlinkSync(repo, path.join(root, "link"));
    const first = daemon();
    const second = daemon();
    const info = await first.start(repo);
    const refusal = await second.start(path.join(root, "link")).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(HostOwnedError);
    expect((refusal as HostOwnedError).ownerPid).toBe(process.pid);
    expect(second.list()).toEqual([]);
    expect(bodyBinary(await first.request(repo, hello))).toBe(`host-of-${info.repositoryId}`);
    await expect(second.request(repo, hello)).rejects.toBeInstanceOf(HostNotRunningError);
  }, 60_000);

  it("two daemons starting at the same instant yield one host and one refusal", async () => {
    const repo = makeRepo("a");
    await new RepositoryRegistry({ stateDir }).register(repo);
    const daemons = [daemon(), daemon(), daemon(), daemon()];
    const outcomes = await Promise.allSettled(daemons.map((d) => d.start(repo)));
    const won = outcomes.filter((o) => o.status === "fulfilled");
    expect(won).toHaveLength(1);
    for (const o of outcomes) if (o.status === "rejected") expect(o.reason).toBeInstanceOf(HostOwnedError);
    expect(daemons.flatMap((d) => d.list())).toHaveLength(1);
  }, 60_000);

  it("a request for a repository with no running host is refused", async () => {
    const repo = makeRepo("a");
    const d = daemon();
    await expect(d.request(repo, hello)).rejects.toBeInstanceOf(HostNotRunningError);
    await d.start(repo);
    await d.stop();
    await expect(d.request(repo, hello)).rejects.toBeInstanceOf(HostNotRunningError);
  }, 60_000);

  function writeWorker(): string {
    const file = path.join(root, "worker.mts");
    fs.writeFileSync(file, `
      import { RepositoryRegistry } from ${JSON.stringify(path.resolve("src/daemon/repository-registry.ts"))};
      import { HostSupervisor, HostOwnedError } from ${JSON.stringify(path.resolve("src/daemon/host-supervisor.ts"))};
      const [stateDir, target, binary] = process.argv.slice(2);
      const s = new HostSupervisor({ registry: new RepositoryRegistry({ stateDir }), stateDir, binary, expectedIdentity: ${JSON.stringify({ protocol: PROTOCOL, ...NATIVE_IDENTITY, binary: "graft-echo-host 0.1.0" })} });
      try {
        const info = await s.start(target);
        console.log(JSON.stringify({ ok: true, hostPid: info.hostPid }));
      } catch (e) {
        console.log(JSON.stringify({ ok: false, owned: e instanceof HostOwnedError, message: String(e) }));
      }
      process.stdin.resume();
      process.stdin.on("end", async () => { await s.stop(); process.exit(0); });
    `);
    return file;
  }

  interface Worker { readonly result: Promise<{ ok: boolean; owned?: boolean; hostPid?: number; message?: string }>; readonly pid: number; end(): Promise<void>; kill(): Promise<void> }

  function startWorker(file: string, target: string): Worker {
    const tsx = path.resolve("node_modules/.bin/tsx");
    const child = spawn(tsx, [file, stateDir, target, binary], { stdio: ["pipe", "pipe", "inherit"] });
    const exited = new Promise<void>((resolve) => child.on("exit", () => { resolve(); }));
    const result = new Promise<{ ok: boolean; owned?: boolean; hostPid?: number; message?: string }>((resolve) => {
      let out = "";
      child.stdout.on("data", (c: Buffer) => {
        out += c.toString();
        const line = out.split("\n").find((l) => l.startsWith("{"));
        if (line !== undefined) resolve(JSON.parse(line) as { ok: boolean });
      });
    });
    return {
      result,
      pid: child.pid ?? -1,
      end: async () => { child.stdin.end(); await exited; },
      kill: async () => { child.kill("SIGKILL"); await exited; },
    };
  }

  it("concurrent daemon starts on one repository yield exactly one host", async () => {
    const repo = makeRepo("a");
    fs.symlinkSync(repo, path.join(root, "link"));
    await new RepositoryRegistry({ stateDir }).register(repo);
    const file = writeWorker();
    const workers = [repo, path.join(root, "link"), repo, path.join(root, "link"), repo].map((t) => startWorker(file, t));
    const results = await Promise.all(workers.map((w) => w.result));
    const winners = results.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    for (const loser of results.filter((r) => !r.ok)) expect(loser.owned, loser.message).toBe(true);
    const hostPid = winners[0]?.hostPid ?? -1;
    expect(alive(hostPid)).toBe(true);
    await Promise.all(workers.map((w) => w.end()));
    expect(await until(() => !alive(hostPid))).toBe(true);
  }, 120_000);

  it("a daemon killed without cleanup leaves no live host and the repository can be started again", async () => {
    const repo = makeRepo("a");
    const file = writeWorker();
    const first = startWorker(file, repo);
    const started = await first.result;
    expect(started.ok).toBe(true);
    const oldHost = started.hostPid ?? -1;
    expect(alive(oldHost)).toBe(true);
    await first.kill();
    expect(await until(() => !alive(oldHost))).toBe(true);
    const d = daemon();
    const info = await d.start(repo);
    expect(info.hostPid).not.toBe(oldHost);
    expect(alive(info.hostPid)).toBe(true);
    expect(bodyBinary(await d.request(repo, hello))).toBe(`host-of-${info.repositoryId}`);
  }, 120_000);

  it("a host that dies fails its requests and can be started again", async () => {
    const repo = makeRepo("a");
    const d = daemon();
    const info = await d.start(repo);
    process.kill(info.hostPid, "SIGKILL");
    await expect(d.request(repo, hello)).rejects.toBeInstanceOf(HostNotRunningError);
    const again = await d.start(repo);
    expect(again.hostPid).not.toBe(info.hostPid);
    expect(bodyBinary(await d.request(repo, hello))).toBe(`host-of-${info.repositoryId}`);
  }, 60_000);

  it("replaces the record of a dead owner", async () => {
    const repo = makeRepo("a");
    const entry = await new RepositoryRegistry({ stateDir }).register(repo);
    const deadPid = (spawnSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).stdout.trim());
    fs.mkdirSync(path.join(stateDir, "hosts"), { recursive: true });
    fs.writeFileSync(ownerFile(entry.namespace), JSON.stringify({ format: "graft.host-owner/1", daemonId: "gone", daemonPid: Number(deadPid), hostPid: Number(deadPid) }));
    const d = daemon();
    const info = await d.start(repo);
    expect(alive(info.hostPid)).toBe(true);
    const record = JSON.parse(fs.readFileSync(ownerFile(entry.namespace), "utf8")) as { daemonId: string; hostPid: number };
    expect(record.daemonId).not.toBe("gone");
    expect(record.hostPid).toBe(info.hostPid);
  }, 60_000);

  it.each([
    ["not json", "{"],
    ["unknown field", JSON.stringify({ format: "graft.host-owner/1", daemonId: "x", daemonPid: 1, hostPid: 2, extra: true })],
    ["wrong format", JSON.stringify({ format: "other", daemonId: "x", daemonPid: 1, hostPid: 2 })],
  ])("fails closed on a corrupt owner record (%s) and leaves it in place", async (_name, content) => {
    const repo = makeRepo("a");
    const entry = await new RepositoryRegistry({ stateDir }).register(repo);
    fs.mkdirSync(path.join(stateDir, "hosts"), { recursive: true });
    fs.writeFileSync(ownerFile(entry.namespace), content);
    const d = daemon();
    await expect(d.start(repo)).rejects.toBeInstanceOf(HostOwnerCorruptError);
    expect(fs.readFileSync(ownerFile(entry.namespace), "utf8")).toBe(content);
    expect(d.list()).toEqual([]);
  }, 60_000);

  /** A scripted stand-in host: answers `hello` with the given stage and body, optionally ignoring stdin close. */
  function fakeHost(opts: { stage?: string; body?: Record<string, unknown>; lingerOnClose?: boolean }): string {
    const file = path.join(root, `fake-host-${String(Math.random()).slice(2)}.mjs`);
    const body = { protocol: PROTOCOL, ...NATIVE_IDENTITY, limits: {}, ...opts.body };
    fs.writeFileSync(file, `#!${process.execPath}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const req = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    process.stdout.write(JSON.stringify({ requestId: req.requestId, stage: ${JSON.stringify(opts.stage ?? "settled")}, final: true, body: ${JSON.stringify(body)} }) + "\\n");
  }
});
${opts.lingerOnClose === true ? 'process.stdin.on("end", () => { setInterval(() => undefined, 1000); });' : ""}
`, { mode: 0o755 });
    return file;
  }

  function daemonWith(fake: string, extra: { stopGraceMs?: number } = {}): HostSupervisor {
    const s = new HostSupervisor({
      registry: new RepositoryRegistry({ stateDir }),
      stateDir,
      binary: fake,
      expectedIdentity: { protocol: PROTOCOL, ...NATIVE_IDENTITY },
      ...extra,
    });
    supervisors.push(s);
    return s;
  }

  it.each(["protocol", "binary", "echoPin", "package"])("refuses a host whose hello reports another %s, kills it and records no owner (E6, M5)", async (field) => {
    const repo = makeRepo("a");
    const entry = await new RepositoryRegistry({ stateDir }).register(repo);
    const d = daemonWith(fakeHost({ body: { [field]: "other" } }));
    const refusal = await d.start(repo).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(HostIdentityMismatchError);
    expect((refusal as HostIdentityMismatchError).code).toBe("protocol-mismatch");
    expect((refusal as HostIdentityMismatchError).fields).toEqual([field]);
    expect(d.list()).toEqual([]);
    expect(fs.existsSync(ownerFile(entry.namespace))).toBe(false);
    await expect(d.request(repo, hello)).rejects.toBeInstanceOf(HostNotRunningError);
  }, 60_000);

  it("refuses a host whose hello does not settle even when its identity matches", async () => {
    const repo = makeRepo("a");
    const d = daemonWith(fakeHost({ stage: "rejected" }));
    const refusal = await d.start(repo).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).not.toBeInstanceOf(HostIdentityMismatchError);
    expect(d.list()).toEqual([]);
  }, 60_000);

  it("stop kills a host that ignores its stdin closing, after the grace period", async () => {
    const repo = makeRepo("a");
    const d = daemonWith(fakeHost({ lingerOnClose: true }), { stopGraceMs: 200 });
    const info = await d.start(repo);
    expect(alive(info.hostPid)).toBe(true);
    await d.stop();
    expect(await until(() => !alive(info.hostPid))).toBe(true);
    expect(d.list()).toEqual([]);
  }, 30_000);

  it("refuses while the owner daemon is dead but its host is still alive", async () => {
    const repo = makeRepo("a");
    const entry = await new RepositoryRegistry({ stateDir }).register(repo);
    const deadPid = Number(spawnSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).stdout.trim());
    const survivor = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
    try {
      fs.mkdirSync(path.join(stateDir, "hosts"), { recursive: true });
      fs.writeFileSync(ownerFile(entry.namespace), JSON.stringify({ format: "graft.host-owner/1", daemonId: "gone", daemonPid: deadPid, hostPid: survivor.pid }));
      const d = daemon();
      const refusal = await d.start(repo).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(HostOwnedError);
      expect((refusal as HostOwnedError).hostPid).toBe(survivor.pid);
      expect(d.list()).toEqual([]);
    } finally {
      survivor.kill("SIGKILL");
    }
  }, 60_000);

  it("stopping the daemon stops every host and is idempotent", async () => {
    const d = daemon();
    const infos = [await d.start(makeRepo("a")), await d.start(makeRepo("b")), await d.start(makeRepo("c"))];
    expect(d.list()).toHaveLength(3);
    await d.stop();
    await d.stop();
    for (const i of infos) {
      expect(await until(() => !alive(i.hostPid))).toBe(true);
      expect(fs.existsSync(ownerFile(i.namespace))).toBe(false);
    }
    await expect(d.start(makeRepo("d"))).rejects.toThrow(/stopped/);
  }, 60_000);
});
