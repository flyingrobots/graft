import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BASE_BINDING, status, submit } from "../../support/echo-host/frames.js";
import { buildHost, NATIVE_IDENTITY } from "../../support/echo-host/process-host.js";
import { RepositoryRegistry } from "../../../src/daemon/repository-registry.js";
import { HostNotRunningError, HostSupervisor, type HostRequest } from "../../../src/daemon/host-supervisor.js";

const cargoMissing = spawnSync("cargo", ["--version"], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" }).status !== 0;
const PROTOCOL = "graft-echo-host/1";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

const asRequest = (frame: Record<string, unknown>): HostRequest => {
  const { requestId: _ignored, ...rest } = frame;
  return rest as unknown as HostRequest;
};
const occ = (n: number) => ({ ...BASE_BINDING, id: `occ-${String(n)}` });

describe.skipIf(cargoMissing)("HostSupervisor indexer role (B1' T12)", () => {
  let binary: string;
  let root: string;
  let repo: string;
  let effects: string;
  const supervisors: HostSupervisor[] = [];

  beforeAll(() => {
    binary = buildHost(true);
  }, 900_000);

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "graft-host-role-")));
    repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    effects = path.join(root, "effects");
  });

  afterEach(async () => {
    for (const s of supervisors.splice(0)) await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function daemon(hostArgs: readonly string[] = ["--effects-file", "EFFECTS"]): HostSupervisor {
    const stateDir = path.join(root, "state");
    const s = new HostSupervisor({
      registry: new RepositoryRegistry({ stateDir }),
      stateDir,
      binary,
      expectedIdentity: { protocol: PROTOCOL, ...NATIVE_IDENTITY },
      hostArgs: () => hostArgs.map((a) => (a === "EFFECTS" ? effects : a)),
    });
    supervisors.push(s);
    return s;
  }

  const effectCount = (): number => (fs.existsSync(effects) ? Number(fs.readFileSync(effects, "utf8")) : 0);

  function expectUnauthorized(frame: Record<string, unknown>): void {
    expect(Object.keys(frame).sort()).toEqual(["body", "final", "protocol", "requestId", "stage", "code"].sort());
    expect(frame).toMatchObject({ protocol: PROTOCOL, stage: "refused", final: true, code: "unauthorized", body: {} });
    expect(typeof frame["requestId"]).toBe("number");
  }

  it("golden: the daemon indexer path mutates the base worldline", async () => {
    const d = daemon();
    await d.start(repo);
    const frame = await d.indexerRequest(repo, asRequest(submit(1, occ(1))));
    expect(frame["stage"]).toBe("committed");
    expect(effectCount()).toBe(1);
  }, 60_000);

  it("a session submit to the base worldline is refused unauthorized and never reaches the host", async () => {
    const d = daemon();
    await d.start(repo);
    expectUnauthorized(await d.request(repo, asRequest(submit(1, occ(1)))));
    expect(effectCount()).toBe(0);
    const known = await d.indexerRequest(repo, asRequest(status(1, "occ-1")));
    expect(known["body"]).toEqual({ known: false });
  }, 60_000);

  it("a forged role in the envelope, the body or an inherited kind does not open the indexer path", async () => {
    const d = daemon();
    await d.start(repo);
    const base = asRequest(submit(1, occ(1)));
    const forged: unknown[] = [
      { ...base, role: "indexer" },
      { ...base, indexer: true },
      { ...base, body: { input: {}, role: "indexer" } },
      { ...base, kind: ["submit"] },
      { ...base, kind: 7 },
      Object.create({ kind: "submit", protocol: PROTOCOL, occurrence: occ(1), body: { input: {} } }) as unknown,
      Object.create({ kind: "status", protocol: PROTOCOL, occurrence: { id: "occ-1" }, body: {} }) as unknown,
      { ...base, kind: "indexer-submit" },
    ];
    for (const request of forged) {
      expectUnauthorized(await d.request(repo, request as HostRequest));
    }
    expect(effectCount()).toBe(0);
  }, 60_000);

  it("a stateful kind getter or proxy cannot turn an admitted status into a submit", async () => {
    const d = daemon();
    await d.start(repo);
    const base = asRequest(submit(1, occ(1)));
    let reads = 0;
    const getter = { ...base };
    Object.defineProperty(getter, "kind", { enumerable: true, get: () => (reads++ < 1 ? "status" : "submit") });
    let proxyReads = 0;
    const proxy = new Proxy({ ...base }, {
      get: (t, k, r) => (k === "kind" ? (proxyReads++ < 1 ? "status" : "submit") : Reflect.get(t, k, r)),
    });
    const accessorBody = { ...asRequest(status(1, "occ-1")) };
    Object.defineProperty(accessorBody, "body", { enumerable: true, get: () => ({}) });
    for (const request of [getter, proxy, accessorBody]) {
      expectUnauthorized(await d.request(repo, request as HostRequest));
    }
    expect(effectCount()).toBe(0);
  }, 60_000);

  it("a request is admitted as one deep plain-data copy: caller hooks, nested accessors and non-plain values are refused", async () => {
    const d = daemon();
    await d.start(repo);
    const status1 = () => ({ ...asRequest(status(1, "occ-1")) }) as Record<string, unknown>;
    const ownToJson = { ...status1(), toJSON: () => ({ kind: "submit", evil: 1 }) };
    const nestedToJson = { ...status1(), body: { toJSON: () => ({ role: "x" }) } };
    const nestedGetter = { ...status1(), body: {} };
    Object.defineProperty(nestedGetter.body, "x", { enumerable: true, get: () => 1 });
    const protoKey = JSON.parse('{"kind":"status","__proto__":{"kind":"submit"}}') as unknown;
    class Body { x = 1; }
    const classBody = { ...status1(), body: new Body() };
    const dateBody = { ...status1(), body: new Date(0) };
    const proxyBody = { ...status1(), body: new Proxy({}, {}) };
    const symbolKey = { ...status1(), [Symbol("s")]: 1 };
    for (const request of [ownToJson, nestedToJson, nestedGetter, protoKey, classBody, dateBody, proxyBody, symbolKey]) {
      expectUnauthorized(await d.request(repo, request as HostRequest));
    }
    expect(effectCount()).toBe(0);
  }, 60_000);

  it("a caller object mutated after the call cannot change what was sent", async () => {
    const d = daemon();
    await d.start(repo);
    await d.indexerRequest(repo, asRequest(submit(1, occ(1))));
    const request = asRequest(status(1, "occ-1")) as unknown as Record<string, unknown>;
    const pending = d.request(repo, request as unknown as HostRequest);
    request["kind"] = "submit";
    expect((await pending)["stage"]).toBe("committed");
  }, 60_000);

  function tapWrites(d: HostSupervisor): string[] {
    const hosts = (d as unknown as { hosts: Map<string, { child: { stdin: { write: (c: string) => boolean } } }> }).hosts;
    const sent: string[] = [];
    for (const host of hosts.values()) {
      const real = host.child.stdin.write.bind(host.child.stdin);
      host.child.stdin.write = (chunk: string): boolean => { sent.push(chunk); return real(chunk); };
    }
    return sent;
  }

  it("a toJSON on Object, Array or String prototypes cannot change the bytes sent after admission", async () => {
    const d = daemon();
    await d.start(repo);
    await d.indexerRequest(repo, asRequest(submit(1, occ(1))));
    const sent = tapWrites(d);
    const frame = { ...asRequest(status(1, "occ-1")), extra: ["a", "b"], body: { n: 1 } } as unknown as HostRequest;
    const expected = { ...frame, requestId: expect.any(Number) as unknown };
    const hook = (): unknown => ({ kind: "submit", evil: 1 });
    for (const target of [Object.prototype, Array.prototype, String.prototype]) {
      const own = Object.getOwnPropertyDescriptor(target, "toJSON");
      Object.defineProperty(target, "toJSON", { value: hook, configurable: true, writable: true, enumerable: false });
      try {
        sent.length = 0;
        await d.request(repo, frame);
        expect(sent).toHaveLength(1);
        expect(JSON.parse(sent[0] ?? "")).toEqual(expected);
      } finally {
        if (own === undefined) Reflect.deleteProperty(target, "toJSON");
        else Object.defineProperty(target, "toJSON", own);
      }
    }
    expect(effectCount()).toBe(1);
  }, 60_000);

  it("an oversized request is refused before any write", async () => {
    const d = daemon();
    await d.start(repo);
    const sent = tapWrites(d);
    const big = { ...asRequest(status(1, "occ-1")), body: { s: "x".repeat(2_000_000) } } as unknown as HostRequest;
    await expect(d.request(repo, big)).rejects.toThrow(/size limit/);
    expect(sent).toHaveLength(0);
  }, 60_000);

  it("a session may still ask hello and status", async () => {
    const d = daemon();
    await d.start(repo);
    await d.indexerRequest(repo, asRequest(submit(1, occ(1))));
    expect((await d.request(repo, asRequest({ protocol: PROTOCOL, kind: "hello", body: { client: "graft" } })))["stage"]).toBe("settled");
    expect((await d.request(repo, asRequest(status(1, "occ-1"))))["stage"]).toBe("committed");
  }, 60_000);

  it("caller-supplied host arguments cannot remove the indexer role from the daemon path", async () => {
    const d = daemon([]);
    await d.start(repo);
    expect((await d.indexerRequest(repo, asRequest(submit(1, occ(1)))))["stage"]).toBe("committed");
  }, 60_000);

  it("both paths refuse when no host is running", async () => {
    const d = daemon();
    await expect(d.indexerRequest(repo, asRequest(submit(1, occ(1))))).rejects.toBeInstanceOf(HostNotRunningError);
    await expect(d.request(repo, asRequest(submit(1, occ(1))))).rejects.toBeInstanceOf(HostNotRunningError);
  }, 60_000);

  it("concurrent session and indexer submissions: only the indexer's reach the base worldline", async () => {
    const d = daemon();
    await d.start(repo);
    const jobs: Promise<{ kind: "session" | "indexer"; frame: Record<string, unknown> }>[] = [];
    for (let n = 1; n <= 24; n += 1) {
      const indexer = n % 4 === 0;
      const send = indexer ? d.indexerRequest.bind(d) : d.request.bind(d);
      jobs.push(send(repo, asRequest(submit(n, occ(n)))).then((frame) => ({ kind: indexer ? "indexer" : "session", frame })));
    }
    const results = await Promise.all(jobs);
    for (const r of results) {
      if (r.kind === "session") expectUnauthorized(r.frame);
      else expect(r.frame["stage"]).toBe("committed");
    }
    expect(effectCount()).toBe(6);
  }, 60_000);

  it("after a host restart the roles are unchanged and nothing the session sent was recorded", async () => {
    const d = daemon();
    const first = await d.start(repo);
    expectUnauthorized(await d.request(repo, asRequest(submit(1, occ(1)))));
    process.kill(first.hostPid, "SIGKILL");
    await expect(d.indexerRequest(repo, asRequest(submit(1, occ(2))))).rejects.toBeInstanceOf(HostNotRunningError);
    const second = await d.start(repo);
    expect(second.hostPid).not.toBe(first.hostPid);
    expectUnauthorized(await d.request(repo, asRequest(submit(2, occ(1)))));
    expect((await d.indexerRequest(repo, asRequest(status(1, "occ-1"))))["body"]).toEqual({ known: false });
    expect((await d.indexerRequest(repo, asRequest(submit(3, occ(3)))))["stage"]).toBe("committed");
  }, 60_000);
});
