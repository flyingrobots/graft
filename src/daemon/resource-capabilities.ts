// Resource-scoped control-plane capabilities (G2.2).
//
// A session grant (G2.1) can carry capabilities that name exact resources. A
// request is authorized only when an authenticated, live grant holds a
// capability covering every resource the request touches. Anything not proven
// fails closed. See docs/design/SURFACE_g2-2-resource-scoped-capabilities.md.

import type { SessionGrantRegistry, AuthRefusal } from "./session-auth.js";

export const RESOURCE_KINDS = ["workspace", "view", "history-binding", "registry"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

interface CapabilitySpec {
  readonly actions: readonly string[];
  readonly kinds: readonly ResourceKind[];
}

const SPECS = {
  "workspace-read": { actions: ["status", "explain"], kinds: ["workspace", "view", "history-binding"] },
  "workspace-manage-cache": { actions: ["clear", "prune"], kinds: ["view"] },
  "workspace-manage-history": {
    actions: ["pause", "resume", "purge", "relink", "forget"],
    kinds: ["history-binding", "workspace"],
  },
  "workspace-mutate-target": { actions: ["mutate"], kinds: ["workspace"] },
  "registry-list": { actions: ["list"], kinds: ["workspace"] },
  "registry-admin": { actions: [], kinds: ["registry"] },
} as const satisfies Record<string, CapabilitySpec>;

export type CapabilityName = keyof typeof SPECS;
const CAPABILITY_NAMES = Object.keys(SPECS) as CapabilityName[];

const ADMIN_ACTIONS: readonly string[] = [
  ...new Set(CAPABILITY_NAMES.flatMap((name) => SPECS[name].actions as readonly string[])),
];

function actionsOf(name: CapabilityName): readonly string[] {
  return name === "registry-admin" ? ADMIN_ACTIONS : SPECS[name].actions;
}

export interface ResourceRef {
  readonly kind: ResourceKind;
  readonly id?: string;
}

export interface CapabilityRequest {
  readonly capability: CapabilityName;
  readonly action: string;
  readonly resources: readonly ResourceRef[];
}

export type AttachResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "unknown-grant" | "invalid-capability" };

export type CapabilityDecision =
  | { readonly ok: true; readonly grantId: string }
  | { readonly ok: false; readonly reason: AuthRefusal | "not-granted" | "invalid-request" };

interface StoredCapability {
  readonly capability: CapabilityName;
  readonly kind: ResourceKind;
  readonly ids: ReadonlySet<string>;
  readonly actions: ReadonlySet<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const hasOnlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key));

const isName = (value: unknown): value is CapabilityName =>
  typeof value === "string" && Object.hasOwn(SPECS, value);

const isKind = (value: unknown): value is ResourceKind =>
  typeof value === "string" && (RESOURCE_KINDS as readonly string[]).includes(value);

const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function parseCapability(input: unknown): StoredCapability | undefined {
  if (!isRecord(input) || !isName(input["capability"]) || !isRecord(input["resource"])) return undefined;
  const capability = input["capability"];
  const resource = input["resource"];
  if (!isKind(resource["kind"])) return undefined;
  const kind = resource["kind"];
  if (!(SPECS[capability].kinds as readonly ResourceKind[]).includes(kind)) return undefined;
  if (capability === "registry-admin") {
    if (!hasOnlyKeys(input, ["capability", "resource"]) || !hasOnlyKeys(resource, ["kind"])) return undefined;
    return { capability, kind, ids: new Set(), actions: new Set(ADMIN_ACTIONS) };
  }
  if (!hasOnlyKeys(input, ["capability", "resource", "actions"]) || !hasOnlyKeys(resource, ["kind", "ids"])) {
    return undefined;
  }
  const ids = resource["ids"];
  const actions = input["actions"];
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(isId)) return undefined;
  if (!Array.isArray(actions) || actions.length === 0) return undefined;
  const allowed = actionsOf(capability);
  if (!actions.every((a): a is string => typeof a === "string" && allowed.includes(a))) return undefined;
  return { capability, kind, ids: new Set(ids), actions: new Set(actions) };
}

function parseResource(input: unknown): ResourceRef | undefined {
  if (!isRecord(input) || !isKind(input["kind"]) || !hasOnlyKeys(input, ["kind", "id"])) return undefined;
  if (input["kind"] === "registry") return Object.keys(input).length === 1 ? { kind: "registry" } : undefined;
  return isId(input["id"]) ? { kind: input["kind"], id: input["id"] } : undefined;
}

function parseRequest(input: unknown): CapabilityRequest | undefined {
  if (!isRecord(input) || !hasOnlyKeys(input, ["capability", "action", "resources"])) return undefined;
  const { capability, action, resources } = input;
  if (!isName(capability) || typeof action !== "string" || !actionsOf(capability).includes(action)) return undefined;
  if (!Array.isArray(resources) || resources.length === 0) return undefined;
  const parsed = resources.map(parseResource);
  if (parsed.some((r) => r === undefined)) return undefined;
  return { capability, action, resources: parsed as ResourceRef[] };
}

function covers(held: StoredCapability, resource: ResourceRef): boolean {
  if (held.kind !== resource.kind) return false;
  return resource.id !== undefined && held.ids.has(resource.id);
}

export class ResourceCapabilityStore {
  private readonly byGrant = new Map<string, StoredCapability[]>();

  constructor(private readonly sessions: SessionGrantRegistry) {}

  /** Daemon-side only: attach a capability to an issued grant. Malformed definitions attach nothing. */
  attach(grantId: string, capability: unknown): AttachResult {
    if (this.sessions.epochOf(grantId) === undefined) return { ok: false, reason: "unknown-grant" };
    const parsed = parseCapability(capability);
    if (parsed === undefined) return { ok: false, reason: "invalid-capability" };
    const list = this.byGrant.get(grantId) ?? [];
    list.push(parsed);
    this.byGrant.set(grantId, list);
    return { ok: true };
  }

  authorize(credential: string, request: unknown): CapabilityDecision {
    const auth = this.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    const parsed = parseRequest(request);
    if (parsed === undefined) return { ok: false, reason: "invalid-request" };
    return this.decide(auth.grant.grantId, parsed);
  }

  /** Every request must pass; an empty list is refused. */
  authorizeAll(credential: string, requests: readonly unknown[]): CapabilityDecision {
    const auth = this.sessions.authenticate(credential);
    if (!auth.ok) return auth;
    if (requests.length === 0) return { ok: false, reason: "invalid-request" };
    for (const request of requests) {
      const parsed = parseRequest(request);
      if (parsed === undefined) return { ok: false, reason: "invalid-request" };
      const decision = this.decide(auth.grant.grantId, parsed);
      if (!decision.ok) return decision;
    }
    return { ok: true, grantId: auth.grant.grantId };
  }

  /** The subset of `resources` this session may list. Unauthenticated callers see nothing. */
  visibleResources(credential: string, resources: readonly unknown[]): ResourceRef[] {
    const auth = this.sessions.authenticate(credential);
    if (!auth.ok) return [];
    const held = this.byGrant.get(auth.grant.grantId) ?? [];
    const parsed = resources.flatMap((r) => parseResource(r) ?? []);
    if (held.some((h) => h.capability === "registry-admin")) return parsed;
    const listers = held.filter((h) => h.capability === "registry-list");
    return parsed.filter((r) => listers.some((h) => covers(h, r)));
  }

  private decide(grantId: string, request: CapabilityRequest): CapabilityDecision {
    const held = this.byGrant.get(grantId) ?? [];
    if (held.some((h) => h.capability === "registry-admin")) return { ok: true, grantId };
    const mine = held.filter((h) => h.capability === request.capability && h.actions.has(request.action));
    const allCovered = request.resources.every((resource) => mine.some((h) => covers(h, resource)));
    return allCovered ? { ok: true, grantId } : { ok: false, reason: "not-granted" };
  }
}
