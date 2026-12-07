import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { types } from "node:util";
import { createOwnerTokenLock, type OwnerTokenLock } from "../mcp/owner-token-lock.js";
import type { RegistryEntry, RepositoryRegistry } from "./repository-registry.js";

/**
 * Daemon supervision of native Echo hosts (B1' T9, parent packet section
 * Ownership). One host child process per registration; requests route by
 * registration; a second daemon on an owned registration refuses.
 *
 * Exclusivity here is the daemon-level claim only. The proof that the host
 * alone owns the WAL lease (daemon death, upgrade handover, unsupported
 * storage) is T10.
 */

export class HostOwnedError extends Error {
  constructor(readonly ownerPid: number, readonly hostPid: number) {
    super(`The repository's host is owned by daemon pid ${String(ownerPid)} (host pid ${String(hostPid)})`);
  }
}
export class HostOwnerCorruptError extends Error {}
export class HostNotRunningError extends Error {}

/** What a host's `hello` must report; any difference refuses the host (threat model E6, M5). */
export interface ExpectedHostIdentity {
  readonly protocol: string;
  readonly binary: string;
  readonly echoPin: string;
  readonly package: string;
}

/** The host answered `hello` with another identity; the daemon refuses it with `protocol-mismatch` and runs no fallback. */
export class HostIdentityMismatchError extends Error {
  readonly code = "protocol-mismatch";
  constructor(readonly fields: readonly string[]) {
    super(`The host's hello identity does not match the release (protocol-mismatch: ${fields.join(", ")})`);
  }
}

export interface HostInfo {
  readonly repositoryId: string;
  readonly namespace: string;
  readonly hostPid: number;
}

export interface HostRequest {
  readonly protocol: string;
  readonly kind: string;
  readonly body?: unknown;
  readonly occurrence?: unknown;
}

/** An admitted read-only session: a fresh named projection, never a strand (B1' T13a). */
export interface SessionAdmission {
  readonly outcome: "admitted";
  readonly sessionId: string;
  readonly mode: "read-only";
  readonly repositoryId: string;
}

export type HostFrame = Record<string, unknown>;

export interface HostSupervisorOptions {
  readonly registry: RepositoryRegistry;
  readonly stateDir: string;
  /** Path of the graft-echo-host binary. */
  readonly binary: string;
  /** The identity the host must report in `hello`, fixed or per registration. A mismatch refuses the host. */
  readonly expectedIdentity: ExpectedHostIdentity | ((entry: RegistryEntry) => ExpectedHostIdentity);
  /** Extra launch arguments for one registration's host. The supervisor always adds `--indexer` itself (T12). */
  readonly hostArgs?: (entry: RegistryEntry) => readonly string[];
  /** How long a host may take to exit after its stdin closes before it is killed; default 5 s. */
  readonly stopGraceMs?: number;
  /** How long one request may wait for its final frame; default 30 s. */
  readonly requestTimeoutMs?: number;
}

const OWNER_FORMAT = "graft.host-owner/1";
const OWNER_KEYS = ["daemonId", "daemonPid", "format", "hostPid"];
const CLAIM_WAIT_MS = 30_000;
const CLAIM_STALE_MS = 60_000;
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const HANDSHAKE = { protocol: "graft-echo-host/1", kind: "hello", body: { client: "graft" } } as const;

interface OwnerRecord {
  readonly daemonId: string;
  readonly daemonPid: number;
  readonly hostPid: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseOwner(raw: string): OwnerRecord {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new HostOwnerCorruptError("Host owner record is not valid JSON");
  }
  const r = data as Record<string, unknown> | null;
  if (
    r === null || typeof r !== "object" || Array.isArray(r) ||
    Object.keys(r).sort().join() !== OWNER_KEYS.join() ||
    r["format"] !== OWNER_FORMAT || typeof r["daemonId"] !== "string" || !isPid(r["daemonPid"]) || !isPid(r["hostPid"])
  ) {
    throw new HostOwnerCorruptError("Host owner record has an unknown shape");
  }
  return { daemonId: r["daemonId"], daemonPid: r["daemonPid"], hostPid: r["hostPid"] };
}

class RunningHost {
  readonly pending = new Map<number, { resolve: (f: HostFrame) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private partial = "";
  private overflowed = false;
  gone = false;
  readonly exited: Promise<void>;

  constructor(readonly entry: RegistryEntry, readonly child: ChildProcess, readonly hostPid: number, private readonly timeoutMs: number) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { this.onData(chunk); });
    child.stdin?.on("error", () => undefined);
    // A post-spawn child error must not become an uncaught daemon exception; exit settles the host.
    child.on("error", () => undefined);
    this.exited = new Promise<void>((resolve) => {
      child.on("exit", () => {
        this.gone = true;
        for (const waiter of this.pending.values()) waiter.reject(new HostNotRunningError("The host exited"));
        this.pending.clear();
        resolve();
      });
    });
  }

  private onData(chunk: string): void {
    if (this.overflowed) {
      const at = chunk.indexOf("\n");
      if (at < 0) return;
      this.overflowed = false;
      chunk = chunk.slice(at + 1);
    }
    this.partial += chunk;
    if (!this.partial.includes("\n") && this.partial.length > MAX_LINE_CHARS) {
      // An unterminated line past the cap is dropped, never buffered without bound.
      this.partial = "";
      this.overflowed = true;
      return;
    }
    for (let at = this.partial.indexOf("\n"); at >= 0; at = this.partial.indexOf("\n")) {
      const line = this.partial.slice(0, at);
      this.partial = this.partial.slice(at + 1);
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame === null || typeof frame !== "object") continue;
      const f = frame as HostFrame;
      const id = f["requestId"];
      if (typeof id !== "number" || f["final"] !== true) continue;
      const waiter = this.pending.get(id);
      if (waiter === undefined) continue;
      this.pending.delete(id);
      waiter.resolve(f);
    }
  }

  /** A refusal built here for a request that must not reach the host. */
  refusal(code: "unauthorized" | "unsupported" | "malformed" = "unauthorized"): HostFrame {
    return { protocol: "graft-echo-host/1", requestId: this.nextId++, stage: "refused", final: true, code, body: {} };
  }

  send(request: HostRequest): Promise<HostFrame> {
    if (this.gone) return Promise.reject(new HostNotRunningError("The host exited"));
    const copy = snapshotPlain(request);
    if (copy === null) return Promise.reject(new Error("The request is not plain data"));
    const requestId = this.nextId;
    const line = encodeFrame(copy, requestId);
    if (line === null) return Promise.reject(new Error("The request exceeds the frame size limit"));
    this.nextId++;
    return new Promise<HostFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("The host did not answer in time"));
      }, this.timeoutMs);
      this.pending.set(requestId, {
        resolve: (f) => { clearTimeout(timer); resolve(f); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.child.stdin?.write(line);
    });
  }
}

export class HostSupervisor {
  private readonly daemonId = randomUUID();
  private readonly hosts = new Map<string, RunningHost>();
  private readonly starting = new Map<string, Promise<HostInfo>>();
  private readonly lock: OwnerTokenLock = createOwnerTokenLock({ staleLockMs: CLAIM_STALE_MS, lockWaitMs: CLAIM_WAIT_MS });
  private stopped = false;

  constructor(private readonly options: HostSupervisorOptions) {}

  list(): readonly HostInfo[] {
    return [...this.hosts.values()].filter((h) => !h.gone).map((h) => info(h));
  }

  async start(target: string): Promise<HostInfo> {
    if (this.stopped) throw new Error("The host supervisor is stopped");
    const entry = await this.options.registry.register(target);
    const running = this.hosts.get(entry.repositoryId);
    if (running !== undefined && !running.gone) return info(running);
    const inflight = this.starting.get(entry.repositoryId);
    if (inflight !== undefined) return inflight;
    const attempt = this.claimAndSpawn(entry).finally(() => { this.starting.delete(entry.repositoryId); });
    this.starting.set(entry.repositoryId, attempt);
    return attempt;
  }

  /**
   * The session path (B1' T12). A role belongs to the connection origin, never
   * to a request: only `hello` and `status` are forwarded, and every other
   * kind, `submit` included, is refused `unauthorized` here without reaching
   * the host. An allowlist, so a new kind stays refused until added on purpose.
   */
  async request(target: string, request: HostRequest): Promise<HostFrame> {
    const host = this.runningHost(target);
    const snapshot = snapshotSessionRequest(request);
    if (snapshot === null) return host.refusal();
    return host.send(snapshot);
  }

  /**
   * The daemon's committed-history indexer path: the only way a `submit`
   * reaches the host, which this supervisor launches as the indexer. Hand
   * client-reachable code `request`, never this method.
   */
  async indexerRequest(target: string, request: HostRequest): Promise<HostFrame> {
    return this.runningHost(target).send(request);
  }

  /**
   * Session admission (B1' T13a). Decided here, never sent to the host, so no
   * strand can be allocated: `{ mode: "read-only" }` is admitted; any
   * divergent-context allocation is refused `unsupported` on this pin (the
   * 65th like the first); anything else is refused `malformed`. The result is
   * a fresh projection and nothing of the request is echoed.
   */
  admitSession(target: string, request: unknown): SessionAdmission | HostFrame {
    const host = this.runningHost(target);
    const snapshot = snapshotPlain(request);
    const keys = snapshot === null ? [] : Object.keys(snapshot);
    const mode = snapshot === null ? undefined : snapshot["mode"];
    if (mode === "divergent") return host.refusal("unsupported");
    if (mode !== "read-only" || keys.length !== 1) return host.refusal("malformed");
    return { outcome: "admitted", sessionId: randomUUID(), mode: "read-only", repositoryId: host.entry.repositoryId };
  }

  private runningHost(target: string): RunningHost {
    const entry = this.options.registry.lookup(target);
    const host = entry === null ? undefined : this.hosts.get(entry.repositoryId);
    if (host === undefined || host.gone) throw new HostNotRunningError("No host is running for this repository");
    return host;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.starting.values()]);
    const hosts = [...this.hosts.values()];
    this.hosts.clear();
    await Promise.all(hosts.map(async (host) => {
      await this.terminate(host);
      this.releaseOwner(host.entry);
    }));
  }

  private ownerPath(entry: RegistryEntry): string {
    return path.join(this.options.stateDir, "hosts", `${entry.namespace}.owner`);
  }

  private async claimAndSpawn(entry: RegistryEntry): Promise<HostInfo> {
    const dir = path.join(this.options.stateDir, "hosts");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(dir, `${entry.namespace}.claim`);
    const token = await this.lock.acquire(lockPath);
    try {
      this.assertNotOwnedByAnother(entry);
      const host = await this.spawnHost(entry);
      this.writeOwner(entry, host.hostPid);
      if (this.stopped) {
        await this.terminate(host);
        this.releaseOwner(entry);
        throw new Error("The host supervisor is stopped");
      }
      this.hosts.set(entry.repositoryId, host);
      return info(host);
    } finally {
      await this.lock.release(lockPath, token);
    }
  }

  private assertNotOwnedByAnother(entry: RegistryEntry): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.ownerPath(entry), "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const owner = parseOwner(raw);
    if (owner.daemonId === this.daemonId) return;
    if (alive(owner.daemonPid) || alive(owner.hostPid)) throw new HostOwnedError(owner.daemonPid, owner.hostPid);
  }

  private async spawnHost(entry: RegistryEntry): Promise<RunningHost> {
    const child = spawn(this.options.binary, [...(this.options.hostArgs?.(entry) ?? []), "--indexer"], { stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const host = new RunningHost(entry, child, child.pid ?? -1, this.options.requestTimeoutMs ?? 30_000);
    try {
      const frame = await host.send(HANDSHAKE);
      if (frame["stage"] !== "settled") throw new Error("The host refused its handshake");
      const expected = typeof this.options.expectedIdentity === "function" ? this.options.expectedIdentity(entry) : this.options.expectedIdentity;
      const body = (typeof frame["body"] === "object" && frame["body"] !== null ? frame["body"] : {}) as Record<string, unknown>;
      const mismatched = (["protocol", "binary", "echoPin", "package"] as const).filter((f) => body[f] !== expected[f]);
      if (mismatched.length > 0) throw new HostIdentityMismatchError(mismatched);
    } catch (error) {
      await this.terminate(host);
      throw error;
    }
    return host;
  }

  private async terminate(host: RunningHost): Promise<void> {
    if (host.gone) return;
    host.child.stdin?.end();
    const grace = this.options.stopGraceMs ?? 5_000;
    const timer = setTimeout(() => { host.child.kill("SIGKILL"); }, grace);
    await host.exited;
    clearTimeout(timer);
  }

  private writeOwner(entry: RegistryEntry, hostPid: number): void {
    const file = this.ownerPath(entry);
    const tmp = `${file}.${String(process.pid)}.tmp`;
    const record = { format: OWNER_FORMAT, daemonId: this.daemonId, daemonPid: process.pid, hostPid };
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  private releaseOwner(entry: RegistryEntry): void {
    try {
      const owner = parseOwner(fs.readFileSync(this.ownerPath(entry), "utf-8"));
      if (owner.daemonId === this.daemonId) fs.rmSync(this.ownerPath(entry), { force: true });
    } catch {
      // absent or not ours: nothing of ours to remove
    }
  }
}

const SESSION_KINDS: readonly unknown[] = ["hello", "status"];

const MAX_DEPTH = 16;
const MAX_NODES = 10_000;

/**
 * A deep copy of the caller's request into plain data, or null when anything
 * in it is not plain JSON data: an accessor, a function, a `toJSON` or
 * `__proto__` key, a Symbol key, a non-plain object (Proxy, class instance,
 * Date, Map), a non-finite number, or a value past the depth or size bound.
 * Each own property is read once, through its descriptor. The caller's object
 * is never read again: admission and the wire bytes both come from this copy.
 */
function snapshotSessionRequest(request: unknown): HostRequest | null {
  const record = snapshotPlain(request);
  if (record === null || !SESSION_KINDS.includes(record["kind"])) return null;
  return record as unknown as HostRequest;
}

function snapshotPlain(request: unknown): Record<string, unknown> | null {
  const copy = plainCopy(request, 0, { nodes: 0 });
  if (copy === null || typeof copy !== "object" || Array.isArray(copy)) return null;
  return copy as Record<string, unknown>;
}

const MAX_FRAME_BYTES = 1_048_576;

/**
 * The wire line for a frozen plain-data snapshot plus `requestId`, or null when
 * it is over the frame limit. Written here rather than by JSON.stringify so no
 * `toJSON` (own, or on Object, Array or String prototypes) and no inherited
 * property can run or be read: only own descriptors of the snapshot are used.
 */
function encodeFrame(snapshot: Record<string, unknown>, requestId: number): string | null {
  const parts: string[] = [];
  let size = 0;
  const emit = (text: string): boolean => {
    parts.push(text);
    size += text.length;
    return size <= MAX_FRAME_BYTES;
  };
  const walk = (value: unknown): boolean => {
    if (value === null) return emit("null");
    if (typeof value === "string") return emitString(value, emit);
    if (typeof value === "number") return emit(String(value === 0 ? 0 : value));
    if (typeof value === "boolean") return emit(value ? "true" : "false");
    if (Array.isArray(value)) {
      if (!emit("[")) return false;
      for (let i = 0; i < value.length; i++) {
        if (i > 0 && !emit(",")) return false;
        if (!walk(Object.getOwnPropertyDescriptor(value, String(i))?.value)) return false;
      }
      return emit("]");
    }
    if (typeof value !== "object") return false;
    if (!emit("{")) return false;
    let first = true;
    for (const key of Object.getOwnPropertyNames(value)) {
      if (!first && !emit(",")) return false;
      first = false;
      if (!emitString(key, emit) || !emit(":")) return false;
      if (!walk(Object.getOwnPropertyDescriptor(value, key)?.value)) return false;
    }
    return emit("}");
  };
  if (!emit(`{"requestId":${String(requestId)}`)) return null;
  for (const key of Object.getOwnPropertyNames(snapshot)) {
    if (key === "requestId") continue;
    if (!emit(",") || !emitString(key, emit) || !emit(":")) return null;
    if (!walk(Object.getOwnPropertyDescriptor(snapshot, key)?.value)) return null;
  }
  if (!emit("}\n")) return null;
  const line = parts.join("");
  return Buffer.byteLength(line, "utf8") <= MAX_FRAME_BYTES ? line : null;
}

function emitString(value: string, emit: (text: string) => boolean): boolean {
  if (value.length > MAX_FRAME_BYTES) return false;
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c < 0x20 || (c >= 0xd800 && c <= 0xdfff && !isPairedSurrogate(value, i))) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += value.charAt(i);
  }
  return emit(`${out}"`);
}

function isPairedSurrogate(value: string, i: number): boolean {
  const c = value.charCodeAt(i);
  if (c <= 0xdbff) {
    const next = value.charCodeAt(i + 1);
    return next >= 0xdc00 && next <= 0xdfff;
  }
  const prev = value.charCodeAt(i - 1);
  return prev >= 0xd800 && prev <= 0xdbff;
}

const REFUSED = Symbol("refused");

function plainCopy(value: unknown, depth: number, budget: { nodes: number }): unknown {
  const copy = copyValue(value, depth, budget);
  return copy === REFUSED ? null : copy;
}

function copyValue(value: unknown, depth: number, budget: { nodes: number }): unknown {
  if (++budget.nodes > MAX_NODES || depth > MAX_DEPTH) return REFUSED;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : REFUSED;
  if (typeof value !== "object") return REFUSED;
  if (types.isProxy(value)) return REFUSED;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
    if (Array.isArray(value)) return copyArray(value, depth, budget);
  } catch {
    return REFUSED;
  }
  if (proto !== Object.prototype && proto !== null) return REFUSED;
  try {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    if (Object.getOwnPropertySymbols(value).length > 0) return REFUSED;
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === "toJSON" || key === "__proto__") return REFUSED;
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (d === undefined || !("value" in d)) return REFUSED;
      if (d.enumerable !== true) continue;
      const child = copyValue(d.value, depth + 1, budget);
      if (child === REFUSED) return REFUSED;
      Object.defineProperty(out, key, { value: child, enumerable: true, writable: true, configurable: true });
    }
    return Object.freeze(out);
  } catch {
    return REFUSED;
  }
}

function copyArray(value: readonly unknown[], depth: number, budget: { nodes: number }): unknown {
  if (Object.getPrototypeOf(value) !== Array.prototype) return REFUSED;
  if (Object.getOwnPropertySymbols(value).length > 0) return REFUSED;
  const out: unknown[] = [];
  const keys = Object.getOwnPropertyNames(value);
  for (const key of keys) {
    if (key === "length") continue;
    if (key === "toJSON" || !/^(0|[1-9]\d*)$/.test(key)) return REFUSED;
  }
  const length = value.length;
  if (length !== keys.length - 1 || length > MAX_NODES) return REFUSED;
  for (let i = 0; i < length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (d === undefined || !("value" in d)) return REFUSED;
    const child = copyValue(d.value, depth + 1, budget);
    if (child === REFUSED) return REFUSED;
    out.push(child);
  }
  return Object.freeze(out);
}

function info(host: RunningHost): HostInfo {
  return { repositoryId: host.entry.repositoryId, namespace: host.entry.namespace, hostPid: host.hostPid };
}
