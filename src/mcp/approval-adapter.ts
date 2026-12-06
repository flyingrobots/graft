// Approval adapter (G5.2): validates host-issued, plan-bound, single-use
// approval tokens. See docs/design/SURFACE_g5-2-approval-adapter.md.

import * as crypto from "node:crypto";
import { checkPlanFresh, type OperationPlan } from "../contracts/operation-plan.js";
import { RecordGenerationConflictError, RecordQuarantinedError, type RecordStore } from "./record-store.js";

const TOKEN_PREFIX = "gat1";
const MIN_KEY_BYTES = 32;
const APPROVALS_DIR = "approvals";
const TOKEN_ID = /^[0-9a-f]{32}$/;

export interface ApprovalClaimsInput {
  readonly planDigest: string;
  readonly operation: string;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly scope: string;
  readonly audience: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

interface ApprovalClaims extends ApprovalClaimsInput {
  readonly v: 1;
  readonly tokenId: string;
}

const CLAIM_KEYS: readonly string[] = [
  "v", "tokenId", "planDigest", "operation", "workspaceId", "incarnationId", "scope", "audience", "issuedAt", "expiresAt",
];
const STRING_CLAIMS = CLAIM_KEYS.filter((k) => k !== "v");

export type ApprovalRefusal =
  | "APPROVAL_MALFORMED"
  | "APPROVAL_SIGNATURE_INVALID"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_MISMATCH"
  | "APPROVAL_REPLAYED"
  | "APPROVAL_STATE_UNREADABLE"
  | "OPERATION_PLAN_STALE";

export type ApprovalResult =
  | { readonly ok: true; readonly approvalId: string }
  | { readonly ok: false; readonly reason: ApprovalRefusal; readonly fields?: readonly string[] };

export interface ApprovalAdapterOptions {
  readonly store: RecordStore;
  /** Host secret shared with the token issuer; at least 32 bytes. */
  readonly key: Uint8Array;
  /** Audience this adapter serves, for example `graft-daemon`. */
  readonly audience: string;
  readonly now: () => Date;
}

export interface ApprovalAdapter {
  /** Validates the token against the plan and consumes it; a token authorizes once. */
  approve(plan: OperationPlan, token: string): Promise<ApprovalResult>;
}

interface ConsumptionRecord {
  readonly approvalId: string;
  readonly planDigest: string;
  readonly consumedAt: string;
}

function assertKey(key: Uint8Array): void {
  if (key.length < MIN_KEY_BYTES) throw new Error(`Approval key must be at least ${String(MIN_KEY_BYTES)} bytes`);
}

const sign = (key: Uint8Array, payload: string): Buffer => crypto.createHmac("sha256", key).update(payload, "utf8").digest();

/** Host side: mints a token for one reviewed plan. */
export function issueApprovalToken(key: Uint8Array, claims: ApprovalClaimsInput): string {
  assertKey(key);
  const body: ApprovalClaims = { v: 1, tokenId: crypto.randomBytes(16).toString("hex"), ...claims };
  const payload = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  const head = `${TOKEN_PREFIX}.${payload}`;
  return `${head}.${sign(key, head).toString("base64url")}`;
}

function parseClaims(payload: string): ApprovalClaims | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== CLAIM_KEYS.length || !keys.every((k) => CLAIM_KEYS.includes(k))) return undefined;
  if (o["v"] !== 1) return undefined;
  if (!STRING_CLAIMS.every((k) => typeof o[k] === "string")) return undefined;
  if (!TOKEN_ID.test(o["tokenId"] as string)) return undefined;
  return o as unknown as ApprovalClaims;
}

const byCodeUnit = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function createApprovalAdapter(options: ApprovalAdapterOptions): ApprovalAdapter {
  const { store, key, audience, now } = options;
  assertKey(key);

  async function approve(plan: OperationPlan, token: string): Promise<ApprovalResult> {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || parts[1] === "" || parts[2] === "") {
      return { ok: false, reason: "APPROVAL_MALFORMED" };
    }
    const [prefix, payload, signature] = parts as [string, string, string];
    const want = sign(key, `${prefix}.${payload}`);
    const have = Buffer.from(signature, "base64url");
    if (have.length !== want.length || !crypto.timingSafeEqual(have, want)) {
      return { ok: false, reason: "APPROVAL_SIGNATURE_INVALID" };
    }
    const claims = parseClaims(payload);
    if (claims === undefined) return { ok: false, reason: "APPROVAL_MALFORMED" };

    const at = now();
    if (!checkPlanFresh(plan, at).ok) return { ok: false, reason: "OPERATION_PLAN_STALE" };
    const issued = Date.parse(claims.issuedAt);
    const expires = Date.parse(claims.expiresAt);
    if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued > at.getTime() || !(at.getTime() < expires)) {
      return { ok: false, reason: "APPROVAL_EXPIRED" };
    }

    const planApproval = plan.approval;
    const mismatched: string[] = [];
    if (claims.planDigest !== plan.planDigest) mismatched.push("planDigest");
    if (claims.operation !== plan.operation) mismatched.push("operation");
    if (claims.workspaceId !== plan.workspaceId) mismatched.push("workspaceId");
    if (claims.incarnationId !== plan.incarnationId) mismatched.push("incarnationId");
    if (claims.scope !== planApproval["scope"]) mismatched.push("scope");
    if (claims.audience !== audience || claims.audience !== planApproval["audience"]) mismatched.push("audience");
    if (mismatched.length > 0) return { ok: false, reason: "APPROVAL_MISMATCH", fields: mismatched.sort(byCodeUnit) };

    const approvalId = crypto.createHash("sha256").update(claims.tokenId, "utf8").digest("hex").slice(0, 32);
    const record: ConsumptionRecord = { approvalId, planDigest: plan.planDigest, consumedAt: at.toISOString() };
    try {
      await store.write(`${APPROVALS_DIR}/${approvalId}.json`, record, { expectedGeneration: 0, failClosedOnQuarantine: true });
    } catch (error: unknown) {
      if (error instanceof RecordGenerationConflictError) return { ok: false, reason: "APPROVAL_REPLAYED" };
      if (error instanceof RecordQuarantinedError) return { ok: false, reason: "APPROVAL_STATE_UNREADABLE" };
      throw error;
    }
    return { ok: true, approvalId };
  }

  return { approve };
}
