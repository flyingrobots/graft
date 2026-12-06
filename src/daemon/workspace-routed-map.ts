// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { scopeAuthorizes } from "../contracts/workspace-scope-algebra.js";
import { OpenedRoot } from "../operations/opened-resource.js";
import { mapOpenedRoot, type MapLimits, type OpenedRootMapResult } from "../operations/opened-root-map.js";
import type { SafeReadOptions } from "../operations/safe-read.js";
import {
  currentIncarnation,
  type WorkspaceRoutedReceipt,
  type WorkspaceRoutedRefusal,
  type WorkspaceRoutedSafeReadDeps,
} from "./workspace-routed-safe-read.js";

const RULE = "workspace-routed-map";

export interface WorkspaceRoutedMapRequest {
  readonly credential: string;
  /** The workspace is derived from the view; the caller never names it. */
  readonly viewId: string;
  /** Workspace-root-relative; the empty string is the workspace root. */
  readonly directory: string;
  readonly operationId: string;
}

export type WorkspaceRoutedMapOutcome =
  | { readonly ok: true; readonly receipt: WorkspaceRoutedReceipt; readonly result: OpenedRootMapResult }
  | { readonly ok: false; readonly reason: WorkspaceRoutedRefusal };

/**
 * Authorizes, receipts and performs a current-snapshot map routed through a
 * workspace view. It uses the gates of the routed `safe_read` (view scope,
 * grant binding, incarnation before and after) and adds the walk's own
 * directory watermarks. Every refusal happens before a directory is listed,
 * except an incarnation that changes during the walk, whose result is dropped.
 */
export async function mapThroughWorkspaceView(
  deps: WorkspaceRoutedSafeReadDeps,
  request: WorkspaceRoutedMapRequest,
  options: SafeReadOptions,
  limits?: MapLimits,
): Promise<WorkspaceRoutedMapOutcome> {
  const auth = deps.sessions.authenticate(request.credential);
  if (!auth.ok) return { ok: false, reason: auth.reason };
  const view = deps.views.describe(request.credential, request.viewId);
  if (!view.ok) return { ok: false, reason: view.reason };
  const binding = deps.bindings.resolve(auth.grant.grantId, view.workspaceId);
  const root = binding === null ? null : deps.opened.resolve(auth.grant.grantId, binding.rootId);
  if (binding === null || !(root instanceof OpenedRoot)) return { ok: false, reason: "not-granted" };
  // The view must provably contain the whole directory; a scope the algebra cannot prove contains nothing.
  const directoryScope = { root: request.directory === "" ? "" : `${request.directory}/`, include: ["**"], exclude: [] };
  const scope = deps.views.scopeOf(request.credential, request.viewId);
  if (!scope.ok || !scopeAuthorizes(scope.scope, directoryScope)) return { ok: false, reason: "not-granted" };

  const issued = deps.issuer.forView(request.credential, request.viewId, {
    operationId: request.operationId,
    rule: RULE,
    grantRoot: binding.grantRoot,
  });
  if (!issued.ok) return { ok: false, reason: issued.reason };

  const before = await currentIncarnation(deps, view.workspaceId);
  if (!before.ok) return { ok: false, reason: before.reason };
  const result = await mapOpenedRoot(root, request.directory, options, limits);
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
