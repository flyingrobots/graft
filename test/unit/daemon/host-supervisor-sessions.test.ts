import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NATIVE_IDENTITY } from "../../support/echo-host/process-host.js";
import { RepositoryRegistry } from "../../../src/daemon/repository-registry.js";
import { HostNotRunningError, HostSupervisor } from "../../../src/daemon/host-supervisor.js";

const PROTOCOL = "graft-echo-host/1";

// A recording host: answers hello with the release identity and logs every line it receives.
// Any strand allocation would have to reach the host as a frame, so the log is the evidence.
const fakeHostSource = (log: string): string => `#!${process.execPath}
const fs = require("node:fs");
const id = ${JSON.stringify({ protocol: PROTOCOL, ...NATIVE_IDENTITY })};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({ protocol: id.protocol, requestId: req.requestId, stage: "settled", final: true, body: req.kind === "hello" ? id : {} }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`;

// Each test spawns a host process; allow for a loaded machine.
describe("HostSupervisor session admission (B1' T13a)", { timeout: 30_000 }, () => {
  let root: string;
  let repo: string;
  let log: string;
  let binary: string;
  const supervisors: HostSupervisor[] = [];

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "graft-host-sessions-")));
    repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
    log = path.join(root, "received.log");
    binary = path.join(root, "fake-host");
    fs.writeFileSync(binary, fakeHostSource(log), { mode: 0o755 });
  });

  afterEach(async () => {
    for (const s of supervisors.splice(0)) await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function daemon(): Promise<HostSupervisor> {
    const stateDir = path.join(root, "state");
    const s = new HostSupervisor({
      registry: new RepositoryRegistry({ stateDir }),
      stateDir,
      binary,
      expectedIdentity: { protocol: PROTOCOL, ...NATIVE_IDENTITY },
    });
    supervisors.push(s);
    await s.start(repo);
    return s;
  }

  const received = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : []);

  function expectRefusal(frame: Record<string, unknown>, code: string): void {
    expect(Object.keys(frame).sort()).toEqual(["body", "code", "final", "protocol", "requestId", "stage"]);
    expect(frame).toMatchObject({ protocol: PROTOCOL, stage: "refused", final: true, code, body: {} });
  }

  it("golden: a read-only session is admitted and allocates no strand", async () => {
    const d = await daemon();
    const handshake = received();
    expect(handshake).toHaveLength(1);
    const admission = d.admitSession(repo, { mode: "read-only" });
    expect(admission).toMatchObject({ outcome: "admitted", mode: "read-only" });
    expect(Object.keys(admission).sort()).toEqual(["mode", "outcome", "repositoryId", "sessionId"]);
    // Nothing reached the host: no frame can have allocated a strand.
    expect(received()).toEqual(handshake);
  });

  it("a divergent-context allocation is refused unsupported and never reaches the host", async () => {
    const d = await daemon();
    const before = received();
    expectRefusal(d.admitSession(repo, { mode: "divergent" }) as Record<string, unknown>, "unsupported");
    expect(received()).toEqual(before);
  });

  it("the 65th divergent request is refused unsupported exactly like the first", async () => {
    const d = await daemon();
    const before = received();
    const codes = new Set<unknown>();
    for (let n = 1; n <= 70; n++) {
      const frame = d.admitSession(repo, { mode: "divergent", context: `ctx-${String(n)}` }) as Record<string, unknown>;
      expectRefusal(frame, "unsupported");
      codes.add(frame["code"]);
    }
    expect([...codes]).toEqual(["unsupported"]);
    expect(received()).toEqual(before);
  });

  it("many read-only sessions interleaved with divergent ones allocate nothing and get distinct ids", async () => {
    const d = await daemon();
    const before = received();
    const ids = new Set<unknown>();
    for (let n = 0; n < 500; n++) {
      const a = d.admitSession(repo, n % 3 === 0 ? { mode: "divergent" } : { mode: "read-only" }) as Record<string, unknown>;
      if (a["outcome"] === "admitted") ids.add(a["sessionId"]);
      else expectRefusal(a, "unsupported");
    }
    expect(ids.size).toBe(333);
    expect(received()).toEqual(before);
  });

  it("an extra field on a read-only request, an unknown mode and non-plain data are refused malformed", async () => {
    const d = await daemon();
    const refusals = [
      { mode: "read-only", strand: "s1" },
      { mode: "read-only", role: "indexer" },
      { mode: "writer" },
      {},
      { mode: 1 },
      null,
      "read-only",
      [],
      Object.create({ mode: "read-only" }) as unknown,
      new Proxy({ mode: "read-only" }, {}),
      { get mode() { return "read-only"; } },
    ];
    for (const request of refusals) expectRefusal(d.admitSession(repo, request) as Record<string, unknown>, "malformed");
  });

  it("an own __proto__ key survives to validation and is refused, not dropped", async () => {
    const d = await daemon();
    const request = JSON.parse('{"mode":"read-only","__proto__":{"mode":"divergent"}}') as unknown;
    expectRefusal(d.admitSession(repo, request) as Record<string, unknown>, "malformed");
  });

  it("an admitted session echoes nothing of the request and a later caller mutation changes nothing", async () => {
    const d = await daemon();
    const request = { mode: "read-only" };
    const admission = d.admitSession(repo, request);
    request.mode = "divergent";
    expect(admission).toMatchObject({ outcome: "admitted", mode: "read-only" });
    expect(admission).not.toBe(request);
  });

  it("a stateful mode getter is never read as an admission", async () => {
    const d = await daemon();
    let reads = 0;
    const request = { get mode() { return reads++ === 0 ? "read-only" : "divergent"; } };
    expectRefusal(d.admitSession(repo, request) as Record<string, unknown>, "malformed");
    expect(reads).toBe(0);
  });

  it("admission refuses when no host is running, and after the host stops", async () => {
    const stateDir = path.join(root, "state2");
    const s = new HostSupervisor({ registry: new RepositoryRegistry({ stateDir }), stateDir, binary, expectedIdentity: { protocol: PROTOCOL, ...NATIVE_IDENTITY } });
    supervisors.push(s);
    expect(() => s.admitSession(repo, { mode: "read-only" })).toThrow(HostNotRunningError);
    await s.start(repo);
    await s.stop();
    expect(() => s.admitSession(repo, { mode: "read-only" })).toThrow(HostNotRunningError);
  });

  it("the session request path still forwards nothing that allocates a strand", async () => {
    const d = await daemon();
    const before = received();
    for (const kind of ["strand", "fork", "allocate", "session"]) {
      expectRefusal(await d.request(repo, { protocol: PROTOCOL, kind }), "unauthorized");
    }
    expect(received()).toEqual(before);
  });
});
