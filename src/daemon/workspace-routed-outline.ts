// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { scopeAuthorizes } from "../contracts/workspace-scope-algebra.js";
import { OpenedRoot } from "../operations/opened-resource.js";
import { outlineOpenedRoot, type OpenedRootOutlineResult } from "../operations/opened-root-outline.js";
import type { SafeReadOptions } from "../operations/safe-read.js";
import {
  currentIncarnation,
  type WorkspaceRoutedReceipt,
  type WorkspaceRoutedRefusal,
  type WorkspaceRoutedSafeReadDeps,
} from "./workspace-routed-safe-read.js";

const RULE = "workspace-routed-outline";

export interface WorkspaceRoutedOutlineRequest {
  readonly credential: string;
  /** The workspace is derived from the view; the caller never names it. */
  readonly viewId: string;
  /** Workspace-root-relative file path. */
  readonly path: string;
  readonly operationId: string;
}

export type WorkspaceRoutedOutlineOutcome =
  | { readonly ok: true; readonly receipt: WorkspaceRoutedReceipt; readonly result: OpenedRootOutlineResult }
  | { readonly ok: false; readonly reason: WorkspaceRoutedRefusal };

/**
 * Authorizes, receipts and performs a current-snapshot `file_outline` routed
 * through a workspace view, with the gates of the routed `safe_read`. Every
 * refusal happens before a byte is read, except an incarnation that changes
 * during the read, whose result is dropped.
 */
export async function outlineThroughWorkspaceView(
  deps: WorkspaceRoutedSafeReadDeps,
  request: WorkspaceRoutedOutlineRequest,
  options: SafeReadOptions,
): Promise<WorkspaceRoutedOutlineOutcome> {
  const auth = deps.sessions.authenticate(request.credential);
  if (!auth.ok) return { ok: false, reason: auth.reason };
  const view = deps.views.describe(request.credential, request.viewId);
  if (!view.ok) return { ok: false, reason: view.reason };
  const binding = deps.bindings.resolve(auth.grant.grantId, view.workspaceId);
  const root = binding === null ? null : deps.opened.resolve(auth.grant.grantId, binding.rootId);
  if (binding === null || !(root instanceof OpenedRoot)) return { ok: false, reason: "not-granted" };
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
  const result = await outlineOpenedRoot(root, request.path, options);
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
