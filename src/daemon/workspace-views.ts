// Stable workspace views (G2.8).
//
// A view ID is derived only from the workspace ID and the normalized scope.
// Grant, epoch and policy data live in a visibilityContext that is handed out
// only to a caller holding a workspace-read capability on that exact view.
// See docs/design/SURFACE_g2-8-stable-workspace-views.md.

import * as crypto from "node:crypto";
import { normalizeScopeDescriptor, type ScopeDescriptor } from "../contracts/workspace-scope.js";
import { encodeCanonicalCbor, type CborValue } from "../echo/canonical-cbor.js";
import { decodeTypedId, deriveTypedId } from "../identity/id-codec.js";
import type { ResourceCapabilityStore } from "./resource-capabilities.js";
import type { SessionGrantRegistry } from "./session-auth.js";

const VIEW_SCHEMA = "graft-workspace-view";
const VIEW_SCHEMA_VERSION = 1;

export interface VisibilityContext {
  readonly grantId: string;
  readonly grantEpoch: number;
  readonly scopeDigest: string;
  readonly policyDigest: string;
}

export type OpenViewResult =
  | { readonly ok: true; readonly viewId: string; readonly visibilityContext: VisibilityContext }
  | { readonly ok: false; readonly reason: "unknown" | "expired" | "revoked" | "not-granted" };

interface ViewDefinition {
  readonly workspaceId: string;
  readonly scope: ScopeDescriptor;
  readonly scopeDigest: string;
}

function sha256Of(value: CborValue): string {
  return `sha256:${crypto.createHash("sha256").update(encodeCanonicalCbor(value)).digest("hex")}`;
}

function normalized(scope: unknown): ScopeDescriptor {
  const result = normalizeScopeDescriptor(scope);
  if (!result.ok) throw new RangeError(`Invalid view scope: ${result.reason} in ${result.field}`);
  return result.scope;
}

function scopeValue(scope: ScopeDescriptor): CborValue {
  return { root: scope.root, include: [...scope.include], exclude: [...scope.exclude] };
}

/** Pure and restart-stable: no grant, epoch, policy or session input. */
export function deriveWorkspaceViewId(workspaceId: string, scope: unknown): string {
  decodeTypedId(workspaceId, "workspace");
  return deriveTypedId("view", [VIEW_SCHEMA, VIEW_SCHEMA_VERSION, workspaceId, scopeValue(normalized(scope))]);
}

function isContext(value: unknown): value is VisibilityContext {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v["grantId"] === "string" && typeof v["grantEpoch"] === "number"
    && typeof v["scopeDigest"] === "string" && typeof v["policyDigest"] === "string";
}

export class WorkspaceViewRegistry {
  private readonly definitions = new Map<string, ViewDefinition>();
  private policyDigest = sha256Of(null);

  constructor(
    private readonly sessions: SessionGrantRegistry,
    private readonly capabilities: ResourceCapabilityStore,
  ) {}

  /** Daemon-side only. Idempotent; throws on a malformed workspace ID or scope. */
  define(workspaceId: string, scope: unknown): string {
    const viewId = deriveWorkspaceViewId(workspaceId, scope);
    if (!this.definitions.has(viewId)) {
      const canonical = normalized(scope);
      this.definitions.set(viewId, { workspaceId, scope: canonical, scopeDigest: sha256Of(scopeValue(canonical)) });
    }
    return viewId;
  }

  /** Host policy changes the digest in visibilityContext, never a view ID. */
  setPolicy(policy: CborValue): void {
    this.policyDigest = sha256Of(policy);
  }

  open(credential: string, viewId: string): OpenViewResult {
    const auth = this.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    const definition = this.definitions.get(viewId);
    const decision = this.capabilities.authorize(credential, {
      capability: "workspace-read",
      action: "status",
      resources: [{ kind: "view", id: viewId }],
    });
    // Unknown and not-granted look identical, so IDs cannot be probed.
    if (definition === undefined || !decision.ok) return { ok: false, reason: "not-granted" };
    return {
      ok: true,
      viewId,
      visibilityContext: {
        grantId: auth.grant.grantId,
        grantEpoch: auth.grant.epoch,
        scopeDigest: definition.scopeDigest,
        policyDigest: this.policyDigest,
      },
    };
  }

  /**
   * What a granted view reveals: its workspace ID and root. Same gate as
   * `open`; unknown and not-granted are indistinguishable.
   */
  describe(credential: string, viewId: string):
    | { readonly ok: true; readonly workspaceId: string; readonly root: string; readonly visibilityContext: VisibilityContext }
    | { readonly ok: false; readonly reason: "unknown" | "expired" | "revoked" | "not-granted" } {
    const opened = this.open(credential, viewId);
    if (!opened.ok) return opened;
    const definition = this.definitions.get(viewId);
    if (definition === undefined) return { ok: false, reason: "not-granted" };
    return {
      ok: true,
      workspaceId: definition.workspaceId,
      root: definition.scope.root,
      visibilityContext: opened.visibilityContext,
    };
  }

  /** The view scope, behind the same gate as `describe`. */
  scopeOf(credential: string, viewId: string):
    | { readonly ok: true; readonly scope: ScopeDescriptor }
    | { readonly ok: false; readonly reason: "unknown" | "expired" | "revoked" | "not-granted" } {
    const opened = this.open(credential, viewId);
    if (!opened.ok) return opened;
    const definition = this.definitions.get(viewId);
    return definition === undefined ? { ok: false, reason: "not-granted" } : { ok: true, scope: definition.scope };
  }

  /** Rechecks the live grant, capability, epoch, scope and policy. Never throws. */
  isCurrent(credential: string, viewId: string, context: unknown): boolean {
    if (!isContext(context)) return false;
    const now = this.open(credential, viewId);
    if (!now.ok) return false;
    const c = now.visibilityContext;
    return c.grantId === context.grantId && c.grantEpoch === context.grantEpoch
      && c.scopeDigest === context.scopeDigest && c.policyDigest === context.policyDigest;
  }
}
