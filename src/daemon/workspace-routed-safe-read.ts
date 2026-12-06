// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { scopeAuthorizes } from "../contracts/workspace-scope-algebra.js";
import { decodeTypedId } from "../identity/id-codec.js";
import type { IncarnationRecords, IncarnationStatus } from "../mcp/incarnation-records.js";
import type { WorkspaceRecordRegistry } from "../mcp/workspace-record-registry.js";
import { OpenedRoot, type OpenedResourceTable } from "../operations/opened-resource.js";
import { safeReadOpenedRoot, type OpenedRootSafeReadResult } from "../operations/opened-root-safe-read.js";
import type { SafeReadOptions } from "../operations/safe-read.js";
import type { BaseReceipt, ReceiptIssuer } from "./receipt-envelope.js";
import type { SessionGrantRegistry } from "./session-auth.js";
import type { WorkspaceViewRegistry } from "./workspace-views.js";

const RULE = "workspace-routed-safe-read";
const STATUSES: readonly IncarnationStatus[] = ["confirmed", "suspect", "replaced", "unknown"];

/** A view receipt that also names the incarnation the read was served from. */
export type WorkspaceRoutedReceipt = Omit<BaseReceipt, "incarnation"> & {
  readonly incarnation: { readonly id: string; readonly status: IncarnationStatus };
};

export interface WorkspaceRoutedSafeReadRequest {
  readonly credential: string;
  /** The workspace is derived from the view; the caller never names it. */
  readonly viewId: string;
  /** Workspace-root-relative. */
  readonly path: string;
  readonly operationId: string;
}

export type WorkspaceRoutedRefusal =
  | "unknown" | "expired" | "revoked" | "not-granted"
  | "workspace-unavailable" | "incarnation-unavailable" | "workspace-replaced" | "incarnation-changed";

export type WorkspaceRoutedSafeReadOutcome =
  | { readonly ok: true; readonly receipt: WorkspaceRoutedReceipt; readonly result: OpenedRootSafeReadResult }
  | { readonly ok: false; readonly reason: WorkspaceRoutedRefusal };

export interface WorkspaceRoutedSafeReadDeps {
  readonly sessions: SessionGrantRegistry;
  readonly views: WorkspaceViewRegistry;
  readonly opened: OpenedResourceTable;
  readonly issuer: ReceiptIssuer;
  readonly workspaces: WorkspaceRecordRegistry;
  readonly incarnations: IncarnationRecords;
  readonly bindings: WorkspaceRootBindings;
}

/**
 * Which opened root serves a workspace for a grant. Daemon-side and in memory:
 * a restart drops every binding and the host binds again, so no read survives
 * a restart on authority the new process never granted.
 */
export class WorkspaceRootBindings {
  private readonly entries = new Map<string, { readonly rootId: string; readonly grantRoot: string }>();

  constructor(
    private readonly sessions: SessionGrantRegistry,
    private readonly opened: OpenedResourceTable,
  ) {}

  /** Throws unless the grant holds the opened root and was issued `grantRoot`. */
  bind(grantId: string, workspaceId: string, rootId: string, grantRoot: string): void {
    decodeTypedId(workspaceId, "workspace");
    if (!(this.opened.resolve(grantId, rootId) instanceof OpenedRoot)) {
      throw new RangeError("The grant does not hold that opened root");
    }
    if (this.sessions.rootsOf(grantId)?.includes(grantRoot) !== true) {
      throw new RangeError("The grant was not issued that root");
    }
    this.entries.set(`${grantId}\0${workspaceId}`, { rootId, grantRoot });
  }

  resolve(grantId: string, workspaceId: string): { readonly rootId: string; readonly grantRoot: string } | null {
    return this.entries.get(`${grantId}\0${workspaceId}`) ?? null;
  }
}

type Current =
  | { readonly ok: true; readonly id: string; readonly status: IncarnationStatus; readonly generation: number }
  | { readonly ok: false; readonly reason: "workspace-unavailable" | "incarnation-unavailable" | "workspace-replaced" };

/**
 * The workspace's current incarnation, read from the durable records. A record
 * that is missing, quarantined (the incarnation read fails closed on a
 * quarantined sibling), invalid or replaced yields no incarnation.
 */
export async function currentIncarnation(deps: WorkspaceRoutedSafeReadDeps, workspaceId: string): Promise<Current> {
  const workspace = await deps.workspaces.get(workspaceId);
  if (workspace.status !== "ok") return { ok: false, reason: "workspace-unavailable" };
  const incarnationId = workspace.data.incarnationId;
  const record = await deps.incarnations.get(workspaceId, incarnationId);
  if (record.status !== "ok") return { ok: false, reason: "incarnation-unavailable" };
  if (record.data.incarnationStatus === "replaced") return { ok: false, reason: "workspace-replaced" };
  return { ok: true, id: incarnationId, status: record.data.incarnationStatus, generation: record.generation };
}

/**
 * Authorizes, receipts and performs a `safe_read` routed through a workspace
 * view: view to workspace to incarnation to the opened root bound for this
 * grant. Every refusal happens before a byte is read, except an incarnation
 * that changes during the read, whose result is discarded.
 */
export async function safeReadThroughWorkspaceView(
  deps: WorkspaceRoutedSafeReadDeps,
  request: WorkspaceRoutedSafeReadRequest,
  options: SafeReadOptions,
): Promise<WorkspaceRoutedSafeReadOutcome> {
  const auth = deps.sessions.authenticate(request.credential);
  if (!auth.ok) return { ok: false, reason: auth.reason };
  const view = deps.views.describe(request.credential, request.viewId);
  if (!view.ok) return { ok: false, reason: view.reason };
  const binding = deps.bindings.resolve(auth.grant.grantId, view.workspaceId);
  const root = binding === null ? null : deps.opened.resolve(auth.grant.grantId, binding.rootId);
  if (binding === null || !(root instanceof OpenedRoot)) return { ok: false, reason: "not-granted" };
  // The view must provably contain the file; a scope the algebra cannot prove contains nothing.
  const fileScope = { root: `${request.path}/`, include: ["**"], exclude: [] };
  const scope = deps.views.scopeOf(request.credential, request.viewId);
  if (!scope.ok || !scopeAuthorizes(scope.scope, fileScope)) return { ok: false, reason: "not-granted" };

  const issued = deps.issuer.forView(request.credential, request.viewId, {
    operationId: request.operationId,
    rule: RULE,
    grantRoot: binding.grantRoot,
  });
  if (!issued.ok) return { ok: false, reason: issued.reason };

  const before = await currentIncarnation(deps, view.workspaceId);
  if (!before.ok) return { ok: false, reason: before.reason };
  const result = await safeReadOpenedRoot(root, request.path, options);
  const after = await currentIncarnation(deps, view.workspaceId);
  if (!after.ok) return { ok: false, reason: "incarnation-changed" };
  if (after.id !== before.id || after.status !== before.status || after.generation !== before.generation) {
    return { ok: false, reason: "incarnation-changed" };
  }
  return {
    ok: true,
    receipt: { ...issued.receipt, incarnation: { id: before.id, status: before.status } },
    result,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((key, i) => key === want[i]);
}

const isString = (value: unknown): value is string => typeof value === "string";

/** Strict guard for the receipt this module returns: no unknown fields, string ids. */
export function isWorkspaceRoutedReceipt(value: unknown): value is WorkspaceRoutedReceipt {
  if (!exactly(value, [
    "schemaVersion", "receiptId", "operationId", "resourceScope", "workspace", "workspaceView", "incarnation",
    "visibilityContext", "policy", "runtime", "redaction", "resolution",
  ])) return false;
  const scope = value["resourceScope"];
  const workspace = value["workspace"];
  const view = value["workspaceView"];
  const incarnation = value["incarnation"];
  const context = value["visibilityContext"];
  const policy = value["policy"];
  return value["schemaVersion"] === 1
    && isString(value["receiptId"])
    && isString(value["operationId"])
    && exactly(scope, ["kind", "workspaceId", "workspaceViewId"])
    && scope["kind"] === "workspace-view" && isString(scope["workspaceId"]) && isString(scope["workspaceViewId"])
    && exactly(workspace, ["id", "root", "rootDisclosure"])
    && isString(workspace["id"]) && workspace["root"] === null && workspace["rootDisclosure"] === "redacted"
    && exactly(view, ["id", "root"]) && isString(view["id"]) && isString(view["root"])
    && exactly(incarnation, ["id", "status"])
    && isString(incarnation["id"]) && STATUSES.includes(incarnation["status"] as IncarnationStatus)
    && exactly(context, ["grantId", "grantEpoch", "scopeDigest", "policyDigest"])
    && isString(context["grantId"]) && typeof context["grantEpoch"] === "number"
    && isString(context["scopeDigest"]) && isString(context["policyDigest"])
    && exactly(policy, ["decision", "rule", "grantId"])
    && policy["decision"] === "allowed" && isString(policy["rule"]) && isString(policy["grantId"])
    && (value["runtime"] === "daemon" || value["runtime"] === "in-process" || value["runtime"] === "in-process-fallback")
    && value["redaction"] === "host-paths-redacted"
    && isRecord(value["resolution"]) && value["resolution"]["kind"] === "workspace-view"
    && Object.keys(value["resolution"]).length === 1;
}
