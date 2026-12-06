// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import type { SafeReadOptions } from "../operations/safe-read.js";
import { OpenedRoot, type OpenedResourceTable } from "../operations/opened-resource.js";
import { safeReadOpenedRoot, type OpenedRootSafeReadResult } from "../operations/opened-root-safe-read.js";
import type { BaseReceipt, ReceiptIssuer } from "./receipt-envelope.js";
import type { SessionGrantRegistry } from "./session-auth.js";
import type { WorkspaceResolution } from "./repository-discovery.js";

export interface OpenedRootSafeReadRequest {
  readonly credential: string;
  /** The G2.7 resolution naming the opened root; it decides the receipt's resolution kind. */
  readonly resolution: Extract<WorkspaceResolution, { readonly rootId: string }>;
  readonly path: string;
  readonly operationId: string;
}

export type OpenedRootSafeReadOutcome =
  | { readonly ok: true; readonly receipt: BaseReceipt; readonly result: OpenedRootSafeReadResult }
  | { readonly ok: false; readonly reason: "unknown" | "expired" | "revoked" | "not-granted" };

export interface OpenedRootSafeReadDeps {
  readonly sessions: SessionGrantRegistry;
  readonly opened: OpenedResourceTable;
  readonly issuer: ReceiptIssuer;
}

const RULE = "opened-root-safe-read";

/**
 * Authorizes, receipts and performs a `safe_read` beneath an opened root.
 *
 * The root id resolves only for the credential's own grant, so a root opened
 * by another session, an object id, a released id or an unknown id is refused
 * with no read and no receipt. Nothing here registers a workspace or writes
 * to the target.
 */
export async function safeReadThroughOpenedRoot(
  deps: OpenedRootSafeReadDeps,
  request: OpenedRootSafeReadRequest,
  options: SafeReadOptions,
): Promise<OpenedRootSafeReadOutcome> {
  const auth = deps.sessions.authenticate(request.credential);
  if (!auth.ok) return { ok: false, reason: auth.reason };
  const root = deps.opened.resolve(auth.grant.grantId, request.resolution.rootId);
  if (!(root instanceof OpenedRoot)) return { ok: false, reason: "not-granted" };
  const issued = deps.issuer.forResolution(request.credential, request.resolution, {
    operationId: request.operationId,
    rule: RULE,
    rootId: request.resolution.rootId,
  });
  if (!issued.ok) return { ok: false, reason: issued.reason };
  const result = await safeReadOpenedRoot(root, request.path, options);
  return { ok: true, receipt: issued.receipt, result };
}
