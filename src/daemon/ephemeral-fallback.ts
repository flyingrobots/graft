// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

// Ephemeral fallback (G3.8). When the daemon, its protocol or its managed store
// is unavailable, a current-state safe_read runs in-process under the same
// policy and says so. History never falls back.
// See docs/design/SURFACE_g3-8-ephemeral-fallback.md.

import { OpenedRoot, type OpenedResourceTable } from "../operations/opened-resource.js";
import { safeReadOpenedRoot, type OpenedRootSafeReadResult } from "../operations/opened-root-safe-read.js";
import type { SafeReadOptions } from "../operations/safe-read.js";
import { ReceiptIssuer, type BaseReceipt } from "./receipt-envelope.js";
import type { SessionGrantRegistry } from "./session-auth.js";
import type { WorkspaceViewRegistry } from "./workspace-views.js";

const OPERATIONS = ["current-state", "history"] as const;
const FAILURES = ["daemon-unavailable", "protocol-incompatible", "store-unwritable"] as const;
const RULE = "ephemeral-fallback-safe-read";

export type FallbackOperation = (typeof OPERATIONS)[number];
export type FallbackFailure = (typeof FAILURES)[number];

export interface FallbackInput {
  readonly operation: FallbackOperation;
  readonly failure: FallbackFailure;
  readonly policyEquivalent: boolean;
}

export type FallbackDecision =
  | {
    readonly allowed: true;
    readonly runtime: "in-process-fallback";
    readonly storage: { readonly registry: "none"; readonly cache: "none" };
  }
  | { readonly allowed: false; readonly reason: "history-requires-daemon" | "not-policy-equivalent" };

/**
 * Copies a caller object once into null-prototype plain data. Only own
 * enumerable keys are read; an own `__proto__` survives as a key so the
 * validator sees (and rejects) it.
 */
function copyPlain(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RangeError(`${label} must be an object`);
  const own = Object.keys(value);
  if (own.length !== keys.length || !own.every((key) => keys.includes(key))) throw new RangeError(`${label} has unknown or missing fields`);
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of own) {
    Object.defineProperty(copy, key, {
      value: (value as Record<string, unknown>)[key], enumerable: true, writable: true, configurable: true,
    });
  }
  return copy;
}

/** Pure: may this failure fall back in-process, and with what posture? */
export function resolveFallback(input: FallbackInput): FallbackDecision {
  const copy = copyPlain(input, ["operation", "failure", "policyEquivalent"], "Fallback input");
  const operation = copy["operation"];
  const failure = copy["failure"];
  const equivalent = copy["policyEquivalent"];
  if (!OPERATIONS.includes(operation as FallbackOperation)) throw new RangeError("Unknown fallback operation");
  if (!FAILURES.includes(failure as FallbackFailure)) throw new RangeError("Unknown fallback failure");
  if (typeof equivalent !== "boolean") throw new RangeError("policyEquivalent must be a boolean");
  if (operation === "history") return Object.freeze({ allowed: false, reason: "history-requires-daemon" });
  if (!equivalent) return Object.freeze({ allowed: false, reason: "not-policy-equivalent" });
  return Object.freeze({
    allowed: true,
    runtime: "in-process-fallback",
    storage: Object.freeze({ registry: "none", cache: "none" }),
  });
}

export type AuthRefusalReason = "unknown" | "expired" | "revoked" | "not-granted";

/** What the daemon-first path gave: an availability failure, or any other outcome returned as is. */
export type PrimaryResult =
  | { readonly ok: false; readonly reason: FallbackFailure | AuthRefusalReason }
  | { readonly ok: true; readonly receipt: BaseReceipt; readonly result: OpenedRootSafeReadResult };

export interface EphemeralFallbackRequest {
  readonly credential: string;
  readonly rootId: string;
  readonly path: string;
  readonly operationId: string;
}

export interface EphemeralFallbackDeps {
  readonly sessions: SessionGrantRegistry;
  readonly views: WorkspaceViewRegistry;
  readonly opened: OpenedResourceTable;
}

export type EphemeralFallbackReceipt = Omit<BaseReceipt, "runtime"> & {
  readonly runtime: "in-process-fallback";
  readonly storage: { readonly registry: "none"; readonly cache: "none" };
};

export type EphemeralFallbackOutcome =
  | { readonly ok: true; readonly receipt: EphemeralFallbackReceipt; readonly result: OpenedRootSafeReadResult }
  | { readonly ok: false; readonly reason: AuthRefusalReason };

const isFailure = (reason: string): reason is FallbackFailure => (FAILURES as readonly string[]).includes(reason);

/**
 * Runs `primary` (the daemon path). Unless it reports an availability failure,
 * its answer is returned as given and nothing reads in-process. On a failure,
 * the caller is authorized again before anything is revealed, the read runs
 * through the same opened-root policy path, and authorization is checked once
 * more after the read.
 */
export async function safeReadWithEphemeralFallback(
  deps: EphemeralFallbackDeps,
  request: EphemeralFallbackRequest,
  options: SafeReadOptions,
  primary: () => Promise<PrimaryResult>,
): Promise<EphemeralFallbackOutcome | PrimaryResult> {
  const copy = copyPlain(request, ["credential", "rootId", "path", "operationId"], "Fallback request");
  const { credential, rootId, path, operationId } = copy;
  if (typeof credential !== "string" || typeof rootId !== "string" || typeof path !== "string" || typeof operationId !== "string") {
    throw new RangeError("Fallback request fields must be strings");
  }
  const first = await primary();
  if (first.ok || !isFailure(first.reason)) return first;
  const failure = first.reason;

  // Authorize before any answer that reveals store state, and again after the await.
  const auth = deps.sessions.authenticate(credential);
  if (!auth.ok) return { ok: false, reason: auth.reason };
  const decision = resolveFallback({ operation: "current-state", failure, policyEquivalent: true });
  if (!decision.allowed) return { ok: false, reason: "not-granted" };
  const root = deps.opened.resolve(auth.grant.grantId, rootId);
  if (!(root instanceof OpenedRoot)) return { ok: false, reason: "not-granted" };

  const issuer = new ReceiptIssuer({ sessions: deps.sessions, views: deps.views, opened: deps.opened, runtime: "in-process-fallback" });
  const issued = issuer.forResolution(credential, { kind: "scoped-directory-workspace", rootId, reason: "no-repository-in-grant" }, { operationId, rule: RULE, rootId });
  if (!issued.ok) return { ok: false, reason: issued.reason };

  const result = await safeReadOpenedRoot(root, path, options);
  const after = deps.sessions.authenticate(credential);
  if (!after.ok) return { ok: false, reason: after.reason };
  if (after.grant.grantId !== auth.grant.grantId) return { ok: false, reason: "not-granted" };
  return { ok: true, receipt: projectReceipt(issued.receipt, decision.storage), result };
}

function projectReceipt(receipt: BaseReceipt, storage: { readonly registry: "none"; readonly cache: "none" }): EphemeralFallbackReceipt {
  if (receipt.runtime !== "in-process-fallback") throw new RangeError("Fallback receipt must come from the fallback issuer");
  const scope = receipt.resourceScope;
  if (scope.kind !== "opened-root") throw new RangeError("Fallback receipt must carry an opened-root scope");
  if (receipt.resolution.kind !== "scoped-directory-workspace") throw new RangeError("Fallback receipt must be a scoped-directory resolution");
  return {
    schemaVersion: 1,
    receiptId: receipt.receiptId,
    operationId: receipt.operationId,
    resourceScope: { kind: "opened-root", rootId: scope.rootId },
    workspace: null,
    workspaceView: null,
    incarnation: null,
    visibilityContext: null,
    policy: { decision: "allowed", rule: receipt.policy.rule, grantId: receipt.policy.grantId },
    runtime: "in-process-fallback",
    redaction: "host-paths-redacted",
    resolution: { kind: "scoped-directory-workspace", reason: receipt.resolution.reason },
    storage: { registry: storage.registry, cache: storage.cache },
  };
}

const RECEIPT_KEYS = [
  "schemaVersion", "receiptId", "operationId", "resourceScope", "workspace", "workspaceView", "incarnation",
  "visibilityContext", "policy", "runtime", "redaction", "resolution", "storage",
];

function exactlyOwn(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Strict guard: no unknown, inherited or non-string-ID fields. */
export function isEphemeralFallbackReceipt(value: unknown): value is EphemeralFallbackReceipt {
  if (!exactlyOwn(value, RECEIPT_KEYS)) return false;
  const scope = value["resourceScope"];
  const policy = value["policy"];
  const resolution = value["resolution"];
  const storage = value["storage"];
  return value["schemaVersion"] === 1
    && typeof value["receiptId"] === "string"
    && typeof value["operationId"] === "string"
    && exactlyOwn(scope, ["kind", "rootId"]) && scope["kind"] === "opened-root" && typeof scope["rootId"] === "string"
    && value["workspace"] === null && value["workspaceView"] === null
    && value["incarnation"] === null && value["visibilityContext"] === null
    && exactlyOwn(policy, ["decision", "rule", "grantId"])
    && policy["decision"] === "allowed" && typeof policy["rule"] === "string" && typeof policy["grantId"] === "string"
    && value["runtime"] === "in-process-fallback"
    && value["redaction"] === "host-paths-redacted"
    && exactlyOwn(resolution, ["kind", "reason"])
    && resolution["kind"] === "scoped-directory-workspace" && typeof resolution["reason"] === "string"
    && exactlyOwn(storage, ["registry", "cache"])
    && storage["registry"] === "none" && storage["cache"] === "none";
}
