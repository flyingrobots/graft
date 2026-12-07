import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { startDaemonServer, type GraftDaemonServer } from "../../../src/mcp/daemon-server.js";
import { createDaemonDisclosureRoute } from "../../../src/mcp/daemon-disclosure-route.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { ControlPlaneDisclosure, ResourceDirectory, assertDisclosureShape } from "../../../src/daemon/control-plane-disclosure.js";

const WS = "ws_4ryqae2e6yt3ihteu43qq35fzu";
const WS2 = "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const PARENT_ROOT = "/Users/someone/parent-repo";
const DOCS = { root: "docs/", include: ["**/*"], exclude: [] };
const SRC = { root: "src/", include: ["**/*"], exclude: [] };

interface Reply { readonly status: number; readonly raw: string; readonly headers: http.IncomingHttpHeaders; readonly json: unknown }

function call(
  socketPath: string,
  method: string,
  urlPath: string,
  options: { readonly credential?: string; readonly body?: string; readonly headers?: Record<string, string> } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.credential !== undefined) headers["authorization"] = `Bearer ${options.credential}`;
    const req = http.request({ socketPath, method, path: urlPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try { json = JSON.parse(raw); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, raw, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    req.end(options.body);
  });
}
const status = (socketPath: string, credential: string | undefined, target: unknown) =>
  call(socketPath, "POST", "/control/v1/status", {
    ...(credential === undefined ? {} : { credential }), body: JSON.stringify(target),
  });
const list = (socketPath: string, credential: string | undefined) =>
  call(socketPath, "POST", "/control/v1/list", { ...(credential === undefined ? {} : { credential }), body: "" });

function plane() {
  const sessions = new SessionGrantRegistry();
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const directory = new ResourceDirectory();
  const docsView = views.define(WS, DOCS);
  const srcView = views.define(WS, SRC);
  directory.add({ kind: "workspace", id: WS });
  directory.add({ kind: "workspace", id: WS2 });
  directory.add({ kind: "view", id: docsView });
  directory.add({ kind: "view", id: srcView });
  directory.add({ kind: "history-binding", id: "hb_docs" });
  const grant = (caps: unknown[]) => {
    const issued = sessions.issue({ roots: [`${PARENT_ROOT}/docs`], ttlMs: 60_000 });
    for (const cap of caps) expect(capabilities.attach(issued.grantId, cap)).toEqual({ ok: true });
    return issued;
  };
  const read = (kind: string, ids: string[]) => ({ capability: "workspace-read", resource: { kind, ids }, actions: ["status"] });
  const lister = (kind: string, ids: string[]) => ({ capability: "registry-list", resource: { kind, ids }, actions: ["list"] });
  const disclosure = new ControlPlaneDisclosure({ sessions, capabilities, views, directory });
  return { sessions, grant, read, lister, disclosure, docsView, srcView };
}

describe("scoped control plane through the daemon entry point", () => {
  const daemons: GraftDaemonServer[] = [];
  const servers: http.Server[] = [];
  const roots: string[] = [];
  afterEach(async () => {
    for (const d of daemons.splice(0)) await d.close();
    for (const s of servers.splice(0)) await new Promise<void>((r) => { s.close(() => { r(); }); });
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
    process.exitCode = 0;
  });
  function dir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "graft-ctl-")); roots.push(d); return d; }
  async function daemon(disclosure?: ControlPlaneDisclosure) {
    const d = dir();
    const started = await startDaemonServer({
      graftDir: d, socketPath: path.join(d, "d.sock"), workerPoolSize: 1, persistedLocalHistoryGraph: false,
      ...(disclosure === undefined ? {} : { scopedControlPlane: disclosure }),
    });
    daemons.push(started);
    return started.socketPath;
  }
  async function stub(service: { status(c: string, r: unknown): unknown; list(c: string): unknown }) {
    const socketPath = path.join(dir(), "s.sock");
    const route = createDaemonDisclosureRoute(service as unknown as ControlPlaneDisclosure);
    const server = http.createServer((req, res) => { if (!route.handle(req, res)) { res.writeHead(404); res.end(); } });
    servers.push(server);
    await new Promise<void>((r) => server.listen(socketPath, r));
    return socketPath;
  }

  it("gives a view-scoped grant redacted status and nothing of the parent root", async () => {
    const p = plane();
    const socket = await daemon(p.disclosure);
    const { credential } = p.grant([p.read("view", [p.docsView])]);
    const reply = await status(socket, credential, { kind: "view", id: p.docsView });
    expect(reply.status).toBe(200);
    assertDisclosureShape(reply.json);
    expect(reply.json).toMatchObject({ ok: true, status: { kind: "view", id: p.docsView, workspaceId: WS, root: null, rootDisclosure: "redacted" } });
    expect(reply.raw + JSON.stringify(reply.headers)).not.toContain("parent-repo");
    expect(reply.headers["cache-control"]).toBe("no-store");
  });

  it("refuses the parent workspace and sibling resources with one indistinguishable refusal", async () => {
    const p = plane();
    const socket = await daemon(p.disclosure);
    const { credential } = p.grant([p.read("view", [p.docsView])]);
    const refusals = [];
    for (const target of [
      { kind: "workspace", id: WS }, { kind: "view", id: p.srcView }, { kind: "history-binding", id: "hb_docs" },
      { kind: "workspace", id: "ws_zzzzzzzzzzzzzzzzzzzzzzzzzz" },
    ]) refusals.push(await status(socket, credential, target));
    for (const r of refusals) { expect(r.status).toBe(403); expect(r.json).toEqual({ ok: false, reason: "not-granted" }); }
    expect(new Set(refusals.map((r) => r.raw)).size).toBe(1);
  });

  it("returns distinct statuses for authentication failures and malformed requests", async () => {
    const p = plane();
    const socket = await daemon(p.disclosure);
    const { credential } = p.grant([p.read("view", [p.docsView])]);
    const unknown = await status(socket, "not-a-credential", { kind: "view", id: p.docsView });
    expect([unknown.status, unknown.json]).toEqual([401, { ok: false, reason: "unknown" }]);
    const missing = await status(socket, undefined, { kind: "view", id: p.docsView });
    expect([missing.status, missing.json]).toEqual([401, { ok: false, reason: "unknown" }]);
    const bad = await call(socket, "POST", "/control/v1/status", { headers: { authorization: "Basic abc" }, body: "{}" });
    expect(bad.status).toBe(401);
    const invalid = await status(socket, credential, { kind: "view" });
    expect([invalid.status, invalid.json]).toEqual([400, { ok: false, reason: "invalid-request" }]);
  });

  it("lists only what the grant exposes, with no count of the rest", async () => {
    const p = plane();
    const socket = await daemon(p.disclosure);
    const { credential } = p.grant([p.lister("workspace", [WS])]);
    const reply = await list(socket, credential);
    expect(reply.status).toBe(200);
    assertDisclosureShape(reply.json);
    expect(reply.json).toEqual({ ok: true, resources: [{ kind: "workspace", id: WS }] });
    const readOnly = p.grant([p.read("view", [p.docsView])]);
    expect((await list(socket, readOnly.credential)).json).toEqual({ ok: true, resources: [] });
    expect((await list(socket, "nope")).status).toBe(401);
  });

  it("drops disclosure the moment a grant is revoked", async () => {
    const p = plane();
    const socket = await daemon(p.disclosure);
    const issued = p.grant([p.read("view", [p.docsView])]);
    expect((await status(socket, issued.credential, { kind: "view", id: p.docsView })).status).toBe(200);
    p.sessions.revoke(issued.grantId);
    const after = await status(socket, issued.credential, { kind: "view", id: p.docsView });
    expect([after.status, after.json]).toEqual([401, { ok: false, reason: "revoked" }]);
  });

  it("does not serve the route when the host supplies no disclosure service", async () => {
    const p = plane();
    const socket = await daemon();
    const { credential } = p.grant([p.read("view", [p.docsView])]);
    const reply = await status(socket, credential, { kind: "view", id: p.docsView });
    expect(reply.status).not.toBe(200);
    expect(reply.json).not.toHaveProperty("reason");
    const health = await call(socket, "GET", "/healthz");
    expect(health.status).toBe(200);
  });

  it("refuses hostile requests before any disclosure", async () => {
    const p = plane();
    const socket = await daemon(p.disclosure);
    const { credential } = p.grant([p.read("workspace", [WS])]);
    const good = JSON.stringify({ kind: "workspace", id: WS });
    expect((await status(socket, credential, { kind: "workspace", id: WS })).status).toBe(200);
    const send = (body: string) => call(socket, "POST", "/control/v1/status", { credential, body });
    expect((await send("{")).status).toBe(400);
    expect((await send(JSON.stringify({ kind: "workspace", id: WS, extra: 1 }))).json).toEqual({ ok: false, reason: "invalid-request" });
    expect((await send(`{"kind":"workspace","id":${JSON.stringify(WS)},"__proto__":{"x":1}}`)).json)
      .toEqual({ ok: false, reason: "invalid-request" });
    expect((await send("x".repeat(100_000))).status).toBe(413);
    expect((await call(socket, "GET", "/control/v1/status", { credential })).status).toBe(405);
    expect((await call(socket, "POST", `/control/v1/status?credential=${credential}`, { body: good })).status).toBe(400);
    expect((await call(socket, "POST", "/control/v1/other", { credential, body: good })).status).toBe(404);
  });

  it("projects only named fields and refuses malformed service output", async () => {
    const socket = await stub({
      status: () => ({ ok: true, status: { kind: "workspace", id: WS, root: PARENT_ROOT, rootDisclosure: "redacted" } }),
      list: () => ({ ok: true, resources: [{ kind: "view", id: "v1", workspaceId: WS }], total: 9 }),
    });
    const s = await status(socket, "c", { kind: "workspace", id: WS });
    expect([s.status, s.json]).toEqual([500, { ok: false, reason: "internal" }]);
    expect(s.raw).not.toContain("parent-repo");
    const l = await list(socket, "c");
    expect([l.status, l.json]).toEqual([500, { ok: false, reason: "internal" }]);
  });

  it("never echoes inherited or extra properties of an otherwise valid result", async () => {
    const inherited = Object.create({ root: PARENT_ROOT, kind: "workspace" }) as Record<string, unknown>;
    const socket = await stub({
      status: () => inherited,
      list: () => ({ ok: true, resources: [Object.assign(Object.create({ id: "x" }) as object, { kind: "view" })] }),
    });
    expect((await status(socket, "c", { kind: "workspace", id: WS })).status).toBe(500);
    expect((await list(socket, "c")).status).toBe(500);
  });

  it("refuses a result whose required field is inherited rather than own", async () => {
    const mixed = Object.assign(Object.create({ rootDisclosure: "redacted" }) as object,
      { kind: "workspace", id: WS, root: null, padding: "redacted" });
    const socket = await stub({ status: () => ({ ok: true, status: mixed }), list: () => ({ ok: true, resources: [] }) });
    const s = await status(socket, "c", { kind: "workspace", id: WS });
    expect([s.status, s.json]).toEqual([500, { ok: false, reason: "internal" }]);
  });

  it("projects a valid result into a fresh object that keeps no extra stored state", async () => {
    const stored = { ok: true, status: { kind: "history-binding", id: "hb_1" } };
    const socket = await stub({ status: () => stored, list: () => ({ ok: true, resources: [{ kind: "view", id: "v1" }] }) });
    const s = await status(socket, "c", { kind: "history-binding", id: "hb_1" });
    expect(s.json).toEqual(stored);
    expect((await list(socket, "c")).json).toEqual({ ok: true, resources: [{ kind: "view", id: "v1" }] });
  });

  function chunked(socketPath: string, credential: string, pieces: string[]): Promise<{ status: number; json: unknown }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        socketPath, method: "POST", path: "/control/v1/status",
        headers: { authorization: `Bearer ${credential}`, "transfer-encoding": "chunked" },
      }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => {
          let json: unknown;
          try { json = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { json = undefined; }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      req.on("error", reject);
      for (const piece of pieces) req.write(piece);
      req.end();
    });
  }

  it("accepts a small chunked request and refuses an oversize one by bytes read", async () => {
    const seen: unknown[] = [];
    const socket = await stub({
      status: (_c: string, r: unknown) => { seen.push(r); return { ok: true, status: { kind: "history-binding", id: "hb_1" } }; },
      list: () => ({ ok: true, resources: [] }),
    });
    const body = JSON.stringify({ kind: "history-binding", id: "hb_1" });
    const small = await chunked(socket, "c", [body.slice(0, 5), body.slice(5)]);
    expect(small.status).toBe(200);
    expect(seen).toEqual([{ kind: "history-binding", id: "hb_1" }]);
    const big = await chunked(socket, "c", Array.from({ length: 64 }, () => "x".repeat(1024)));
    expect(big.status).toBe(413);
    expect(seen).toHaveLength(1);
  });

  it("matches the Bearer scheme case-insensitively and keeps the credential exact", async () => {
    const credentials: string[] = [];
    const socket = await stub({
      status: (c: string) => { credentials.push(c); return { ok: true, status: { kind: "history-binding", id: "hb_1" } }; },
      list: () => ({ ok: true, resources: [] }),
    });
    const body = JSON.stringify({ kind: "history-binding", id: "hb_1" });
    for (const scheme of ["bearer", "BEARER", "BeArEr"]) {
      const r = await call(socket, "POST", "/control/v1/status", { headers: { authorization: `${scheme} AbC` }, body });
      expect(r.status).toBe(200);
    }
    expect(credentials).toEqual(["AbC", "AbC", "AbC"]);
    expect((await call(socket, "POST", "/control/v1/status", { headers: { authorization: "Basic AbC" }, body })).status).toBe(401);
  });

  it("refuses a sparse resources array rather than serializing a hole as null", async () => {
    const socket = await stub({ status: () => ({ ok: true, resources: [] }), list: () => ({ ok: true, resources: new Array(1) as unknown[] }) });
    const l = await list(socket, "c");
    expect([l.status, l.json]).toEqual([500, { ok: false, reason: "internal" }]);
  });

  it("disconnects a client that keeps sending far past the drain allowance, without calling the service", async () => {
    let calls = 0;
    const socket = await stub({
      status: () => { calls += 1; return { ok: true, status: { kind: "history-binding", id: "hb_1" } }; },
      list: () => ({ ok: true, resources: [] }),
    });
    const ceiling = 16 * 1024 * 1024;
    const piece = Buffer.alloc(64 * 1024, 0x78);
    const header = "POST /control/v1/status HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer c\r\nTransfer-Encoding: chunked\r\n\r\n";
    const outcome = await new Promise<{ ended: boolean; written: number }>((resolve) => {
      const client = net.createConnection(socket);
      let written = 0;
      let closed = false;
      client.on("error", () => { /* a reset is the expected end */ });
      client.on("close", () => { closed = true; resolve({ ended: true, written }); });
      const pump = (): void => {
        while (!closed && written < ceiling) {
          const frame = Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from("\r\n")]);
          written += piece.length;
          if (!client.write(frame)) { client.once("drain", pump); return; }
        }
        if (!closed) resolve({ ended: false, written });
      };
      client.write(header, pump);
    });
    expect(outcome.ended).toBe(true);
    expect(outcome.written).toBeLessThan(ceiling);
    expect(calls).toBe(0);
  });
});
