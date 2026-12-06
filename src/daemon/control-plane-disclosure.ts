// Scoped control-plane disclosure (G2.9).
//
// Status and list answers are derived per call from the live grant and carry
// only what its capabilities cover: never a parent root, a hidden count or a
// sibling resource. See docs/design/SURFACE_g2-9-scoped-control-plane-disclosure.md.

import type { ResourceCapabilityStore, ResourceKind, ResourceRef } from "./resource-capabilities.js";
import type { AuthRefusal, SessionGrantRegistry } from "./session-auth.js";
import type { VisibilityContext, WorkspaceViewRegistry } from "./workspace-views.js";

export interface RedactedWorkspaceStatus {
  readonly kind: "workspace";
  readonly id: string;
  readonly root: null;
  readonly rootDisclosure: "redacted";
}

export interface RedactedViewStatus {
  readonly kind: "view";
  readonly id: string;
  readonly workspaceId: string;
  readonly root: null;
  readonly rootDisclosure: "redacted";
  readonly visibilityContext: VisibilityContext;
}

export interface BindingStatus {
  readonly kind: "history-binding";
  readonly id: string;
}

export type ResourceStatus = RedactedWorkspaceStatus | RedactedViewStatus | BindingStatus;

export type StatusResult =
  | { readonly ok: true; readonly status: ResourceStatus }
  | { readonly ok: false; readonly reason: AuthRefusal | "not-granted" | "invalid-request" };

export type ListResult =
  | { readonly ok: true; readonly resources: readonly { readonly kind: ResourceKind; readonly id: string }[] }
  | { readonly ok: false; readonly reason: AuthRefusal };

const KINDS: readonly string[] = ["workspace", "view", "history-binding"];
const NOT_GRANTED = { ok: false, reason: "not-granted" } as const;

/** Host-populated set of resources the daemon knows. It is never returned to a caller as is. */
export class ResourceDirectory {
  private readonly entries = new Map<string, { kind: ResourceKind; id: string }>();

  add(resource: { readonly kind: "workspace" | "view" | "history-binding"; readonly id: string }): void {
    if (!KINDS.includes(resource.kind) || resource.id.length === 0) throw new RangeError("Invalid directory resource");
    this.entries.set(`${resource.kind}\0${resource.id}`, { kind: resource.kind, id: resource.id });
  }

  has(kind: string, id: string): boolean {
    return this.entries.has(`${kind}\0${id}`);
  }

  all(): ResourceRef[] {
    return [...this.entries.values()].map((e) => ({ kind: e.kind, id: e.id }));
  }

  size(): number {
    return this.entries.size;
  }
}

export interface DisclosureOptions {
  readonly sessions: SessionGrantRegistry;
  readonly capabilities: ResourceCapabilityStore;
  readonly views: WorkspaceViewRegistry;
  readonly directory: ResourceDirectory;
}

function parseTarget(input: unknown): { kind: "workspace" | "view" | "history-binding"; id: string } | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const keys = Object.keys(input);
  if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("id")) return undefined;
  const { kind, id } = input as { kind: unknown; id: unknown };
  if (typeof kind !== "string" || !KINDS.includes(kind) || typeof id !== "string" || id.length === 0) return undefined;
  return { kind: kind as "workspace" | "view" | "history-binding", id };
}

export class ControlPlaneDisclosure {
  constructor(private readonly options: DisclosureOptions) {}

  /** Requires `workspace-read` on that exact resource. Unknown and not-granted are identical. */
  status(credential: string, resource: unknown): StatusResult {
    const auth = this.options.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    const target = parseTarget(resource);
    if (target === undefined) return { ok: false, reason: "invalid-request" };
    if (target.kind === "view") {
      const described = this.options.views.describe(credential, target.id);
      if (!described.ok || !this.options.directory.has("view", target.id)) return NOT_GRANTED;
      return {
        ok: true,
        status: {
          kind: "view",
          id: target.id,
          workspaceId: described.workspaceId,
          root: null,
          rootDisclosure: "redacted",
          visibilityContext: described.visibilityContext,
        },
      };
    }
    const decision = this.options.capabilities.authorize(credential, {
      capability: "workspace-read",
      action: "status",
      resources: [target],
    });
    if (!decision.ok || !this.options.directory.has(target.kind, target.id)) return NOT_GRANTED;
    if (target.kind === "workspace") {
      return { ok: true, status: { kind: "workspace", id: target.id, root: null, rootDisclosure: "redacted" } };
    }
    return { ok: true, status: { kind: "history-binding", id: target.id } };
  }

  /** Only resources a `registry-list` or `registry-admin` grant exposes, as bare kind and ID. */
  list(credential: string): ListResult {
    const auth = this.options.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    const visible = this.options.capabilities.visibleResources(credential, this.options.directory.all());
    return {
      ok: true,
      resources: visible.flatMap((r) => (r.id === undefined ? [] : [{ kind: r.kind, id: r.id }])),
    };
  }
}

function exactKeys(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${where} must be an object`);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new TypeError(`Unknown field ${key} in ${where}`);
  }
  for (const key of keys) {
    if (!(key in record)) throw new TypeError(`Missing field ${key} in ${where}`);
  }
  return record;
}

function assertId(value: unknown): void {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("Identifier must be a non-empty string");
}

function assertContext(value: unknown): void {
  const c = exactKeys(value, ["grantId", "grantEpoch", "scopeDigest", "policyDigest"], "visibilityContext");
  if (typeof c["grantId"] !== "string" || typeof c["grantEpoch"] !== "number"
    || typeof c["scopeDigest"] !== "string" || typeof c["policyDigest"] !== "string") {
    throw new TypeError("Malformed visibilityContext");
  }
}

function assertStatus(value: unknown): void {
  if (typeof value !== "object" || value === null) throw new TypeError("status must be an object");
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "history-binding") {
    assertId(exactKeys(value, ["kind", "id"], "status")["id"]);
    return;
  }
  const base = ["kind", "id", "root", "rootDisclosure"];
  const record = exactKeys(value, kind === "view" ? [...base, "workspaceId", "visibilityContext"] : base, "status");
  if (kind !== "view" && kind !== "workspace") throw new TypeError("Unknown status kind");
  if (record["root"] !== null || record["rootDisclosure"] !== "redacted") throw new TypeError("Root must be redacted");
  assertId(record["id"]);
  if (kind === "view") {
    assertId(record["workspaceId"]);
    assertContext(record["visibilityContext"]);
  }
}

/** Throws on any unknown field or a disclosed root; a closed-shape check for every disclosure result. */
export function assertDisclosureShape(value: unknown): void {
  if (typeof value !== "object" || value === null) throw new TypeError("result must be an object");
  const ok = (value as { ok?: unknown }).ok;
  if (ok === false) {
    const r = exactKeys(value, ["ok", "reason"], "result");
    if (typeof r["reason"] !== "string") throw new TypeError("Malformed reason");
    return;
  }
  if ("status" in value) {
    const r = exactKeys(value, ["ok", "status"], "result");
    assertStatus(r["status"]);
    return;
  }
  const r = exactKeys(value, ["ok", "resources"], "result");
  if (!Array.isArray(r["resources"])) throw new TypeError("resources must be an array");
  for (const entry of r["resources"] as unknown[]) {
    const e = exactKeys(entry, ["kind", "id"], "resource");
    if (typeof e["kind"] !== "string" || !KINDS.includes(e["kind"])) throw new TypeError("Unknown resource kind");
    assertId(e["id"]);
  }
}
