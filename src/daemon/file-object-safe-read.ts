// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { FileObjectHandle, type OpenedResourceTable } from "../operations/opened-resource.js";
import {
  safeReadFileObject,
  type FileObjectSafeReadOptions,
  type FileObjectSafeReadResult,
} from "../operations/file-object-safe-read.js";
import type { BaseReceipt, ReceiptIssuer } from "./receipt-envelope.js";
import type { SessionGrantRegistry } from "./session-auth.js";

export interface FileObjectSafeReadRequest {
  readonly credential: string;
  readonly objectId: string;
  readonly operationId: string;
}

export type FileObjectSafeReadOutcome =
  | { readonly ok: true; readonly receipt: BaseReceipt; readonly result: FileObjectSafeReadResult }
  | { readonly ok: false; readonly reason: "unknown" | "expired" | "revoked" | "not-granted" };

export interface FileObjectSafeReadDeps {
  readonly sessions: SessionGrantRegistry;
  readonly opened: OpenedResourceTable;
  readonly issuer: ReceiptIssuer;
}

const RULE = "file-object-safe-read";
const FIELDS = ["credential", "objectId", "operationId"] as const;

/** Copies the request's own string fields once. Unknown, inherited or non-string fields are refused. */
function readRequest(request: FileObjectSafeReadRequest): { credential: string; objectId: string; operationId: string } {
  const copy: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of Reflect.ownKeys(request)) {
    if (typeof key !== "string" || !(FIELDS as readonly string[]).includes(key)) {
      throw new TypeError("file-object safe_read request has an unknown field");
    }
  }
  for (const field of FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(request, field);
    if (descriptor === undefined || !("value" in descriptor) || typeof descriptor.value !== "string") {
      throw new TypeError(`file-object safe_read request needs an own string ${field}`);
    }
    copy[field] = descriptor.value;
  }
  return { credential: copy["credential"] as string, objectId: copy["objectId"] as string, operationId: copy["operationId"] as string };
}

/**
 * Authorizes, receipts and performs a `safe_read` of one file object.
 *
 * The object id resolves only for the credential's own grant, so another
 * session's object, a root id, a released id or an unknown id is refused with no
 * read and no receipt. Authority is checked again after the read: a grant
 * revoked, or an object released, while the read was in flight discloses nothing,
 * not even a refusal. Nothing here registers a workspace or writes to the host.
 */
export async function safeReadThroughFileObject(
  deps: FileObjectSafeReadDeps,
  request: FileObjectSafeReadRequest,
  options: FileObjectSafeReadOptions,
): Promise<FileObjectSafeReadOutcome> {
  const { credential, objectId, operationId } = readRequest(request);
  const auth = deps.sessions.authenticate(credential);
  if (!auth.ok) return { ok: false, reason: auth.reason };
  const handle = deps.opened.resolve(auth.grant.grantId, objectId);
  if (!(handle instanceof FileObjectHandle)) return { ok: false, reason: "not-granted" };
  const issued = deps.issuer.forObject(credential, objectId, { operationId, rule: RULE });
  if (!issued.ok) return { ok: false, reason: issued.reason };
  const result = await safeReadFileObject(handle, options);
  const still = deps.sessions.authenticate(credential);
  if (!still.ok) return { ok: false, reason: still.reason };
  if (deps.opened.resolve(still.grant.grantId, objectId) !== handle) return { ok: false, reason: "not-granted" };
  return { ok: true, receipt: issued.receipt, result };
}
