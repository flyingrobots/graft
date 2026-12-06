import type { SafeReadOptions } from "../operations/safe-read.js";
import type { OpenedResourceTable } from "../operations/opened-resource.js";
import type { OpenedRootSafeReadResult } from "../operations/opened-root-safe-read.js";
import type { BaseReceipt, ReceiptIssuer } from "./receipt-envelope.js";
import type { SessionGrantRegistry } from "./session-auth.js";
import type { WorkspaceResolution } from "./repository-discovery.js";
export interface OpenedRootSafeReadRequest {
  readonly credential: string;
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
export function safeReadThroughOpenedRoot(_d: OpenedRootSafeReadDeps, _r: OpenedRootSafeReadRequest, _o: SafeReadOptions): Promise<OpenedRootSafeReadOutcome> {
  return Promise.reject(new Error("not implemented"));
}
