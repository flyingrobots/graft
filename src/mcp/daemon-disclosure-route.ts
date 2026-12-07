// Daemon route for scoped control-plane status and list (flyingrobots/graft#493).
// Design: docs/design/SURFACE_daemon-scoped-status-list-route.md.
//
// The route only transports. Authorization, redaction and refusal semantics
// stay in `ControlPlaneDisclosure`; this module authenticates nothing itself,
// keeps the credential out of URLs, and answers with fresh named-field
// projections that have passed the closed-shape check.

import type * as http from "node:http";
import type { ControlPlaneDisclosure } from "../daemon/control-plane-disclosure.js";

export const CONTROL_STATUS_PATH = "/control/v1/status";
export const CONTROL_LIST_PATH = "/control/v1/list";
const CONTROL_PREFIX = "/control/";

export const CONTROL_ROUTE_LIMITS = { bodyBytes: 4096, inFlight: 32, timeoutMs: 5000, urlBytes: 2048 } as const;

const DRAIN_ALLOWANCE_BYTES = 1024 * 1024;

type Service = Pick<ControlPlaneDisclosure, "status" | "list">;
interface Projected { readonly ok: boolean; readonly [key: string]: unknown }

const INTERNAL: Projected = { ok: false, reason: "internal" };
const BEARER = /^bearer ([A-Za-z0-9_\-.~+/=]{1,512})$/iu;
const KINDS: readonly string[] = ["workspace", "view", "history-binding"];

/** The value's own enumerable keys must be exactly `keys`; inherited and extra fields refuse. */
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("not an object");
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((k) => Object.hasOwn(value, k))) throw new TypeError("unexpected fields");
  return value as Record<string, unknown>;
}

function str(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("not a string id");
  return value;
}

function projectStatus(value: unknown): Projected {
  if (typeof value !== "object" || value === null) throw new TypeError("status");
  const kind = str((value as { kind?: unknown }).kind);
  if (kind === "history-binding") {
    const r = exact(value, ["kind", "id"]);
    return { kind: "history-binding", id: str(r["id"]) } as unknown as Projected;
  }
  if (kind === "workspace") {
    const r = exact(value, ["kind", "id", "root", "rootDisclosure"]);
    if (r["root"] !== null || r["rootDisclosure"] !== "redacted") throw new TypeError("root");
    return { kind: "workspace", id: str(r["id"]), root: null, rootDisclosure: "redacted" } as unknown as Projected;
  }
  if (kind !== "view") throw new TypeError("kind");
  const r = exact(value, ["kind", "id", "workspaceId", "root", "rootDisclosure", "visibilityContext"]);
  if (r["root"] !== null || r["rootDisclosure"] !== "redacted") throw new TypeError("root");
  const c = exact(r["visibilityContext"], ["grantId", "grantEpoch", "scopeDigest", "policyDigest"]);
  if (typeof c["grantEpoch"] !== "number" || !Number.isFinite(c["grantEpoch"])) throw new TypeError("epoch");
  return {
    kind: "view", id: str(r["id"]), workspaceId: str(r["workspaceId"]), root: null, rootDisclosure: "redacted",
    visibilityContext: {
      grantId: str(c["grantId"]), grantEpoch: c["grantEpoch"], scopeDigest: str(c["scopeDigest"]), policyDigest: str(c["policyDigest"]),
    },
  } as unknown as Projected;
}

/** Validate and rebuild in one pass from named own fields. Throws on any other shape. */
function project(result: unknown): Projected {
  if (typeof result !== "object" || result === null) throw new TypeError("result");
  if (Object.hasOwn(result, "ok") && (result as { ok: unknown }).ok === false) {
    const r = exact(result, ["ok", "reason"]);
    return { ok: false, reason: str(r["reason"]) };
  }
  if (Object.hasOwn(result, "status")) {
    const r = exact(result, ["ok", "status"]);
    if (r["ok"] !== true) throw new TypeError("ok");
    return { ok: true, status: projectStatus(r["status"]) };
  }
  const r = exact(result, ["ok", "resources"]);
  if (r["ok"] !== true || !Array.isArray(r["resources"])) throw new TypeError("resources");
  const source = r["resources"] as unknown[];
  // Array.from visits holes as undefined, so a sparse array fails `exact`.
  const resources = Array.from(source, (entry) => {
    const e = exact(entry, ["kind", "id"]);
    const kind = str(e["kind"]);
    if (!KINDS.includes(kind)) throw new TypeError("kind");
    return { kind, id: str(e["id"]) };
  });
  return { ok: true, resources };
}

function httpStatus(body: Projected): number {
  if (body.ok) return 200;
  switch (body["reason"]) {
    case "unknown": case "expired": case "revoked": return 401;
    case "not-granted": return 403;
    case "invalid-request": return 400;
    default: return 500;
  }
}

export function createDaemonDisclosureRoute(service: Service) {
  const responses = new Set<http.ServerResponse>();

  function reply(res: http.ServerResponse, code: number, body: unknown): void {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
    res.end(JSON.stringify(body));
  }

  function respond(res: http.ServerResponse, produce: () => unknown): void {
    let body: Projected;
    try { body = project(produce()); } catch { reply(res, 500, INTERNAL); return; }
    reply(res, httpStatus(body), body);
  }

  function readBody(req: http.IncomingMessage, res: http.ServerResponse, done: (body: string) => void): void {
    const declared = req.headers["content-length"];
    // The limit applies to the bytes actually read, whatever the framing, and
    // is checked as chunks arrive. Bytes past the limit are discarded
    // unbuffered so a well-behaved client still reads its 413; a client that
    // keeps sending past the drain allowance is disconnected.
    let over = declared !== undefined && (!/^[0-9]+$/u.test(declared) || Number(declared) > CONTROL_ROUTE_LIMITS.bodyBytes);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > CONTROL_ROUTE_LIMITS.bodyBytes) over = true;
      if (size > CONTROL_ROUTE_LIMITS.bodyBytes + DRAIN_ALLOWANCE_BYTES) { res.destroy(); req.destroy(); return; }
      if (over) { chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (over) reply(res, 413, { ok: false, reason: "too-large" });
      else done(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => { res.destroy(); });
  }

  return {
    /** Returns true when the request belongs to this route (and has been or will be answered). */
    handle(req: http.IncomingMessage, res: http.ServerResponse): boolean {
      const rawUrl = req.url ?? "/";
      if (!rawUrl.startsWith(CONTROL_PREFIX)) return false;
      if (Buffer.byteLength(rawUrl) > CONTROL_ROUTE_LIMITS.urlBytes) { reply(res, 414, { ok: false, reason: "invalid-request" }); return true; }
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname !== CONTROL_STATUS_PATH && url.pathname !== CONTROL_LIST_PATH) {
        reply(res, 404, { ok: false, reason: "unsupported" }); return true;
      }
      if (req.method !== "POST") { reply(res, 405, { ok: false, reason: "method-not-allowed" }); return true; }
      if (url.search !== "") { reply(res, 400, { ok: false, reason: "invalid-request" }); return true; }
      const header = req.headers.authorization;
      const credential = typeof header === "string" ? BEARER.exec(header)?.[1] : undefined;
      if (credential === undefined) { reply(res, 401, { ok: false, reason: "unknown" }); req.resume(); return true; }
      if (responses.size >= CONTROL_ROUTE_LIMITS.inFlight) { reply(res, 503, { ok: false, reason: "busy" }); req.resume(); return true; }
      responses.add(res);
      const timer = setTimeout(() => { res.destroy(); }, CONTROL_ROUTE_LIMITS.timeoutMs);
      timer.unref();
      const release = (): void => { clearTimeout(timer); responses.delete(res); };
      res.once("finish", release);
      res.once("close", release);
      const isStatus = url.pathname === CONTROL_STATUS_PATH;
      readBody(req, res, (text) => {
        // The credential is checked by the service in this same synchronous
        // turn that consumes the finished body; no await sits between them.
        if (!isStatus) {
          respond(res, () => (text === "" ? service.list(credential) : service.status(credential, undefined)));
          return;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { parsed = undefined; }
        respond(res, () => service.status(credential, parsed));
      });
      return true;
    },
    close(): void { for (const response of responses) response.destroy(); responses.clear(); },
  };
}
