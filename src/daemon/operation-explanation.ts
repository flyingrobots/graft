// Operation explanation (G3.9).
//
// A caller holding the credential a receipt was issued to can ask why that one
// operation was allowed. Receipts are retained session-only in memory as
// path-free projections, and every explanation re-authorizes against live
// state. See docs/design/SURFACE_g3-9-operation-explanation.md.

import type { BaseReceipt, ReceiptRuntime } from "./receipt-envelope.js";
import type { AuthRefusal, SessionGrantRegistry } from "./session-auth.js";
import type { WorkspaceViewRegistry } from "./workspace-views.js";
import type { OpenedResourceTable } from "../operations/opened-resource.js";

export const DEFAULT_RECEIPT_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_RECEIPT_CAPACITY = 1024;

export type ExplainedScope =
  | { readonly kind: "workspace-view"; readonly workspaceId: string; readonly workspaceViewId: string }
  | { readonly kind: "declared-workspace"; readonly workspaceId: string }
  | { readonly kind: "opened-root"; readonly rootId: string }
  | { readonly kind: "file-object"; readonly objectId: string };

export type ExplainedResolution =
  | { readonly kind: "workspace-view" | "object-only-operation" | "authorized-discovered-git-workspace" | "host-declared-workspace" }
  | { readonly kind: "scoped-directory-workspace"; readonly reason: string };

export interface OperationExplanation {
  readonly receiptId: string;
  readonly operationId: string;
  readonly resourceScope: ExplainedScope;
  readonly workspaceId: string | null;
  readonly viewId: string | null;
  readonly authorizedBy: { readonly grantId: string; readonly rule: string; readonly decision: "allowed" };
  readonly runtime: ReceiptRuntime;
  readonly redaction: "host-paths-redacted";
  readonly resolution: ExplainedResolution;
  readonly retention: { readonly durability: "session-only"; readonly expiresAtMs: number };
}

export type ExplainResult =
  | { readonly ok: true; readonly explanation: OperationExplanation }
  | { readonly ok: false; readonly reason: AuthRefusal | "not-granted" };

/** A retained receipt: path-free named fields, a fresh copy of the receipt it came from. */
export interface StoredReceipt {
  readonly receiptId: string;
  readonly grantId: string;
  readonly operationId: string;
  readonly rule: string;
  readonly runtime: ReceiptRuntime;
  readonly scope: ExplainedScope;
  readonly workspaceId: string | null;
  readonly viewId: string | null;
  readonly resolution: ExplainedResolution;
  readonly expiresAtMs: number;
}

const NOT_GRANTED = { ok: false, reason: "not-granted" } as const;
const RUNTIMES: readonly string[] = ["daemon", "in-process", "in-process-fallback"];
const RESOLUTIONS: readonly string[] = [
  "workspace-view", "object-only-operation", "authorized-discovered-git-workspace",
  "host-declared-workspace", "scoped-directory-workspace",
];

function plain<T extends object>(fields: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out as T;
}

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownKeys(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${where} must be an object`);
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) throw new TypeError(`${where} must be plain data`);
  const own = Object.getOwnPropertyNames(value);
  for (const key of own) if (!keys.includes(key)) throw new TypeError(`Unknown field ${key} in ${where}`);
  for (const key of keys) if (!own.includes(key)) throw new TypeError(`Missing field ${key} in ${where}`);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of own) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) throw new TypeError(`${where}.${key} must be a data property`);
    Object.defineProperty(out, key, { value: descriptor.value as unknown, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function str(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${where} must be a non-empty string`);
  return value;
}

function parseScope(value: unknown): ExplainedScope {
  if (!isRecord(value)) throw new TypeError("resourceScope must be an object");
  const kind = (value as { kind?: unknown }).kind;
  switch (kind) {
    case "workspace-view": {
      const s = ownKeys(value, ["kind", "workspaceId", "workspaceViewId"], "resourceScope");
      return plain({ kind: "workspace-view" as const, workspaceId: str(s["workspaceId"], "workspaceId"), workspaceViewId: str(s["workspaceViewId"], "workspaceViewId") });
    }
    case "declared-workspace": {
      const s = ownKeys(value, ["kind", "workspaceId"], "resourceScope");
      return plain({ kind: "declared-workspace" as const, workspaceId: str(s["workspaceId"], "workspaceId") });
    }
    case "opened-root": {
      const s = ownKeys(value, ["kind", "rootId"], "resourceScope");
      return plain({ kind: "opened-root" as const, rootId: str(s["rootId"], "rootId") });
    }
    case "file-object": {
      const s = ownKeys(value, ["kind", "objectId"], "resourceScope");
      return plain({ kind: "file-object" as const, objectId: str(s["objectId"], "objectId") });
    }
    default:
      throw new TypeError("Unknown resourceScope kind");
  }
}

function parseResolution(value: unknown): ExplainedResolution {
  if (!isRecord(value)) throw new TypeError("resolution must be an object");
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== "string" || !RESOLUTIONS.includes(kind)) throw new TypeError("Unknown resolution kind");
  if (kind === "scoped-directory-workspace") {
    const r = ownKeys(value, ["kind", "reason"], "resolution");
    return plain({ kind, reason: str(r["reason"], "reason") });
  }
  ownKeys(value, ["kind"], "resolution");
  return plain({ kind } as ExplainedResolution);
}

const RECEIPT_KEYS = [
  "schemaVersion", "receiptId", "operationId", "resourceScope", "workspace", "workspaceView", "incarnation",
  "visibilityContext", "policy", "runtime", "redaction", "resolution",
];

export interface ReceiptLedgerOptions {
  readonly nowMs?: () => number;
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  /** Backing map; the host may share it. Records read from it must match their key. */
  readonly store?: Map<string, StoredReceipt>;
}

/** Session-only receipt retention: bounded, TTL-limited, never persisted. */
export class ReceiptLedger {
  private readonly store: Map<string, StoredReceipt>;
  private readonly nowMs: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: ReceiptLedgerOptions = {}) {
    this.store = options.store ?? new Map<string, StoredReceipt>();
    this.nowMs = options.nowMs ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_RECEIPT_CAPACITY;
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) throw new RangeError("Receipt ttlMs must be positive and finite");
    if (!Number.isInteger(this.maxEntries) || this.maxEntries < 1) throw new RangeError("Receipt capacity must be a positive integer");
  }

  /** Copies the receipt into a fresh path-free record. Validates once; never keeps the caller's object. */
  record(receipt: BaseReceipt): void {
    const r = ownKeys(receipt, RECEIPT_KEYS, "receipt");
    const policy = ownKeys(r["policy"], ["decision", "rule", "grantId"], "policy");
    if (policy["decision"] !== "allowed") throw new TypeError("Unknown policy decision");
    const runtime = r["runtime"];
    if (typeof runtime !== "string" || !RUNTIMES.includes(runtime)) throw new TypeError("Unknown runtime");
    const scope = parseScope(r["resourceScope"]);
    const resolution = parseResolution(r["resolution"]);
    const workspace = r["workspace"] === null ? null : str(ownKeys(r["workspace"], ["id", "root", "rootDisclosure"], "workspace")["id"], "workspace.id");
    const view = r["workspaceView"] === null ? null : str(ownKeys(r["workspaceView"], ["id", "root"], "workspaceView")["id"], "workspaceView.id");
    const receiptId = str(r["receiptId"], "receiptId");
    const now = this.nowMs();
    for (const [key, held] of this.store) if (held.expiresAtMs <= now) this.store.delete(key);
    this.store.delete(receiptId);
    this.store.set(receiptId, plain({
      receiptId,
      grantId: str(policy["grantId"], "grantId"),
      operationId: str(r["operationId"], "operationId"),
      rule: str(policy["rule"], "rule"),
      runtime: runtime as ReceiptRuntime,
      scope,
      workspaceId: workspace,
      viewId: view,
      resolution,
      expiresAtMs: now + this.ttlMs,
    }));
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next();
      if (oldest.done === true) break;
      this.store.delete(oldest.value);
    }
  }

  /** Read only. A record that does not match its key, or has expired, is absent. */
  get(receiptId: string): StoredReceipt | undefined {
    const held = this.store.get(receiptId);
    if (held?.receiptId !== receiptId || held.expiresAtMs <= this.nowMs()) return undefined;
    return held;
  }

  size(): number {
    return this.store.size;
  }
}

export interface OperationExplainerOptions {
  readonly sessions: SessionGrantRegistry;
  readonly views: WorkspaceViewRegistry;
  readonly opened: OpenedResourceTable;
  readonly ledger: ReceiptLedger;
  readonly nowMs?: () => number;
}

export class OperationExplainer {
  constructor(private readonly options: OperationExplainerOptions) {}

  /** Receipt-scoped, synchronous and read only: no await separates a check from the answer. */
  explain(credential: string, receiptId: string): ExplainResult {
    const auth = this.options.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    if (typeof receiptId !== "string" || receiptId.length === 0) return NOT_GRANTED;
    const held = this.options.ledger.get(receiptId);
    const grantId = auth.grant.grantId;
    if (held?.grantId !== grantId) return NOT_GRANTED;
    const scope = held.scope;
    switch (scope.kind) {
      case "workspace-view":
        if (!this.options.views.describe(credential, scope.workspaceViewId).ok) return NOT_GRANTED;
        break;
      case "opened-root":
        if (this.options.opened.resolve(grantId, scope.rootId) === null) return NOT_GRANTED;
        break;
      case "file-object":
        if (this.options.opened.resolve(grantId, scope.objectId) === null) return NOT_GRANTED;
        break;
      case "declared-workspace":
        // No live resource backs a host-declared workspace: the only liveness
        // check is the authenticated grant above, plus the receipt-to-grant binding.
        break;
    }
    try {
      return { ok: true, explanation: project(held) };
    } catch {
      return NOT_GRANTED; // a malformed stored record fails closed
    }
  }
}

function project(held: StoredReceipt): OperationExplanation {
  return plain({
    receiptId: held.receiptId,
    operationId: held.operationId,
    resourceScope: parseScope(held.scope),
    workspaceId: held.workspaceId,
    viewId: held.viewId,
    authorizedBy: plain({ grantId: held.grantId, rule: held.rule, decision: "allowed" as const }),
    runtime: held.runtime,
    redaction: "host-paths-redacted" as const,
    resolution: parseResolution(held.resolution),
    retention: plain({ durability: "session-only" as const, expiresAtMs: held.expiresAtMs }),
  });
}

/** Throws on any unknown, inherited or non-string-ID field. A closed-shape check for every explanation. */
export function assertExplanationShape(value: unknown): void {
  const e = ownKeys(value, [
    "receiptId", "operationId", "resourceScope", "workspaceId", "viewId", "authorizedBy", "runtime",
    "redaction", "resolution", "retention",
  ], "explanation");
  str(e["receiptId"], "receiptId");
  str(e["operationId"], "operationId");
  parseScope(e["resourceScope"]);
  for (const key of ["workspaceId", "viewId"]) if (e[key] !== null) str(e[key], key);
  const by = ownKeys(e["authorizedBy"], ["grantId", "rule", "decision"], "authorizedBy");
  str(by["grantId"], "grantId");
  str(by["rule"], "rule");
  if (by["decision"] !== "allowed") throw new TypeError("Unknown decision");
  if (typeof e["runtime"] !== "string" || !RUNTIMES.includes(e["runtime"])) throw new TypeError("Unknown runtime");
  if (e["redaction"] !== "host-paths-redacted") throw new TypeError("Unknown redaction");
  parseResolution(e["resolution"]);
  const retention = ownKeys(e["retention"], ["durability", "expiresAtMs"], "retention");
  if (retention["durability"] !== "session-only" || typeof retention["expiresAtMs"] !== "number") throw new TypeError("Malformed retention");
}
