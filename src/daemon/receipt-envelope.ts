// Base receipt envelope (G2.10).
//
// Every authorized operation can emit one receipt naming its resource scope,
// visibility context, runtime, authorizing grant, redaction posture and how
// the workspace or object resolved. A receipt never invents a workspace and
// never carries a host path, a credential or a parent root.
// See docs/design/SURFACE_g2-10-base-receipt-envelope.md.

import * as crypto from "node:crypto";
import { objectOnlyReceiptFields, OpenedResourceTable, FileObjectHandle, OpenedRoot } from "../operations/opened-resource.js";
import type { OpenedRootScope, FileObjectScope } from "../operations/opened-resource.js";
import type { WorkspaceResolution } from "./repository-discovery.js";
import type { SessionGrantRegistry } from "./session-auth.js";
import type { ReceiptLedger } from "./operation-explanation.js";
import type { VisibilityContext, WorkspaceViewRegistry } from "./workspace-views.js";

export type ReceiptRuntime = "daemon" | "in-process" | "in-process-fallback";

export interface WorkspaceViewScope {
  readonly kind: "workspace-view";
  readonly workspaceId: string;
  readonly workspaceViewId: string;
}

export interface DeclaredWorkspaceScope { readonly kind: "declared-workspace"; readonly workspaceId: string }

export type ReceiptResourceScope = WorkspaceViewScope | DeclaredWorkspaceScope | OpenedRootScope | FileObjectScope;

export interface ReceiptWorkspace {
  readonly id: string;
  readonly root: null;
  readonly rootDisclosure: "redacted";
}

export type ReceiptResolution =
  | { readonly kind: "workspace-view" }
  | { readonly kind: "object-only-operation" }
  | { readonly kind: "authorized-discovered-git-workspace" }
  | { readonly kind: "host-declared-workspace" }
  | { readonly kind: "scoped-directory-workspace"; readonly reason: string };

export interface BaseReceipt {
  readonly schemaVersion: 1;
  readonly receiptId: string;
  readonly operationId: string;
  readonly resourceScope: ReceiptResourceScope;
  readonly workspace: ReceiptWorkspace | null;
  readonly workspaceView: { readonly id: string; readonly root: string } | null;
  readonly incarnation: null;
  readonly visibilityContext: VisibilityContext | null;
  readonly policy: { readonly decision: "allowed"; readonly rule: string; readonly grantId: string };
  readonly runtime: ReceiptRuntime;
  /** Posture: no host path, credential or parent root is carried. */
  /** Host paths outside the session grant are redacted; the authorized view root is disclosed as an absolute path. */
  readonly redaction: "host-paths-redacted";
  readonly resolution: ReceiptResolution;
}

export type ReceiptResult =
  | { readonly ok: true; readonly receipt: BaseReceipt }
  | { readonly ok: false; readonly reason: "unknown" | "expired" | "revoked" | "not-granted" };

export interface ReceiptRequest {
  readonly operationId: string;
  readonly rule: string;
  /** Opened-root ID for a resolution receipt that has no scope of its own. */
  readonly rootId?: string;
  /**
   * For a view receipt under a multi-root grant: which of the grant roots the
   * view sits under. It must be one of the grant roots, else not-granted.
   */
  readonly grantRoot?: string;
}

export interface ReceiptIssuerOptions {
  readonly sessions: SessionGrantRegistry;
  readonly views: WorkspaceViewRegistry;
  readonly opened: OpenedResourceTable;
  readonly runtime: ReceiptRuntime;
  readonly randomBytes?: (size: number) => Uint8Array;
  /** When set, every issued receipt is retained session-only for `explain-operation`. */
  readonly ledger?: ReceiptLedger;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** `rct_` plus 128 random bits in the G0 lowercase base32 form. Not a frozen G0 kind, so not in the ID codec. */
function newReceiptId(randomBytes: (size: number) => Uint8Array = crypto.randomBytes): string {
  let bits = 0;
  let value = 0;
  let out = "rct_";
  for (const byte of randomBytes(16)) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET.charAt((value << (5 - bits)) & 31);
  return out;
}

const NOT_GRANTED = { ok: false, reason: "not-granted" } as const;

function checkRequest(request: ReceiptRequest): void {
  if (request.operationId.length === 0) throw new RangeError("Receipt operationId must not be empty");
  if (request.rule.length === 0) throw new RangeError("Receipt rule must not be empty");
}

/** Joins an absolute grant root and a normalized, root-relative view root without node:path. */
function joinAuthorizedRoot(grantRoot: string, viewRoot: string): string {
  const base = grantRoot.replace(/\/+$/, "");
  const rel = viewRoot.replace(/^\/+|\/+$/g, "");
  const joined = rel === "" ? base : `${base}/${rel}`;
  return joined === "" ? "/" : joined;
}

export class ReceiptIssuer {
  constructor(private readonly options: ReceiptIssuerOptions) {}

  private build(
    request: ReceiptRequest,
    grantId: string,
    parts: Pick<BaseReceipt, "resourceScope" | "workspace" | "workspaceView" | "visibilityContext" | "resolution">,
  ): BaseReceipt {
    const receipt: BaseReceipt = {
      schemaVersion: 1,
      receiptId: newReceiptId(this.options.randomBytes),
      operationId: request.operationId,
      ...parts,
      incarnation: null,
      policy: { decision: "allowed", rule: request.rule, grantId },
      runtime: this.options.runtime,
      redaction: "host-paths-redacted",
    };
    this.options.ledger?.record(receipt);
    return receipt;
  }

  /** True only when this grant holds the opened root (an object ID or foreign root does not count). */
  private holdsRoot(grantId: string, rootId: string): boolean {
    return this.options.opened.resolve(grantId, rootId) instanceof OpenedRoot;
  }

  /** A view receipt exists only for a caller holding a capability on that exact view. */
  forView(credential: string, viewId: string, request: ReceiptRequest): ReceiptResult {
    checkRequest(request);
    const described = this.options.views.describe(credential, viewId);
    if (!described.ok) return described;
    const auth = this.options.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    // The view does not name its root, so a multi-root grant is ambiguous: fail closed.
    const [first, ...rest] = auth.grant.roots;
    const grantRoot = request.grantRoot === undefined
      ? (rest.length > 0 ? undefined : first)
      : auth.grant.roots.find((root) => root === request.grantRoot);
    if (grantRoot === undefined) return NOT_GRANTED;
    return {
      ok: true,
      receipt: this.build(request, auth.grant.grantId, {
        resourceScope: { kind: "workspace-view", workspaceId: described.workspaceId, workspaceViewId: viewId },
        workspace: { id: described.workspaceId, root: null, rootDisclosure: "redacted" },
        workspaceView: { id: viewId, root: joinAuthorizedRoot(grantRoot, described.root) },
        visibilityContext: described.visibilityContext,
        resolution: { kind: "workspace-view" },
      }),
    };
  }

  /** An object handle resolves only for its holder and gives an object-only receipt. */
  forObject(credential: string, objectId: string, request: ReceiptRequest): ReceiptResult {
    checkRequest(request);
    const auth = this.options.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    const resource = this.options.opened.resolve(auth.grant.grantId, objectId);
    if (!(resource instanceof FileObjectHandle)) return NOT_GRANTED;
    const fields = objectOnlyReceiptFields(resource);
    return {
      ok: true,
      receipt: this.build(request, auth.grant.grantId, {
        resourceScope: fields.resourceScope,
        workspace: fields.workspace,
        workspaceView: fields.workspaceView,
        visibilityContext: null,
        resolution: { kind: "object-only-operation" },
      }),
    };
  }

  /** Maps a G2.7 resolution to a receipt. No locator or host path is carried over. */
  forResolution(credential: string, resolution: WorkspaceResolution, request: ReceiptRequest): ReceiptResult {
    checkRequest(request);
    const auth = this.options.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    const grantId = auth.grant.grantId;
    switch (resolution.kind) {
      case "object-only-operation": {
        const held = this.options.opened.resolve(grantId, resolution.receipt.resourceScope.objectId);
        if (!(held instanceof FileObjectHandle)) return NOT_GRANTED;
        return {
          ok: true,
          receipt: this.build(request, grantId, {
            resourceScope: resolution.receipt.resourceScope,
            workspace: null,
            workspaceView: null,
            visibilityContext: null,
            resolution: { kind: "object-only-operation" },
          }),
        };
      }
      case "scoped-directory-workspace":
        if (!this.holdsRoot(grantId, resolution.rootId)) return NOT_GRANTED;
        return {
          ok: true,
          receipt: this.build(request, grantId, {
            resourceScope: { kind: "opened-root", rootId: resolution.rootId },
            workspace: null,
            workspaceView: null,
            visibilityContext: null,
            resolution: { kind: "scoped-directory-workspace", reason: resolution.reason },
          }),
        };
      case "authorized-discovered-git-workspace":
        if (request.rootId !== resolution.rootId || !this.holdsRoot(grantId, resolution.rootId)) return NOT_GRANTED;
        return {
          ok: true,
          receipt: this.build(request, grantId, {
            resourceScope: { kind: "opened-root", rootId: resolution.rootId },
            workspace: null,
            workspaceView: null,
            visibilityContext: null,
            resolution: { kind: "authorized-discovered-git-workspace" },
          }),
        };
      case "host-declared-workspace":
        return {
          ok: true,
          receipt: this.build(request, grantId, {
            resourceScope: { kind: "declared-workspace", workspaceId: resolution.workspaceId },
            workspace: { id: resolution.workspaceId, root: null, rootDisclosure: "redacted" },
            workspaceView: null,
            visibilityContext: null,
            resolution: { kind: "host-declared-workspace" },
          }),
        };
    }
  }
}
