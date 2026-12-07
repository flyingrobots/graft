// Cache policy backend (G4.3).
//
// A workspace's retention.cachePolicy decides whether durable derived artifacts
// are written or served. Resolution fails closed: anything unregistered,
// unknown or malformed is no-store, and a quarantined metadata record is
// reported rather than defaulted. Sensitive inputs are never cached under any
// policy. See docs/design/SURFACE_g4-3-cache-policy-backend.md.

import { isConfidentialPath } from "../policy/confidential.js";
import type { ExclusionPolicy } from "../mcp/exclusion-policy.js";
import { createRecordStore, type RecordStoreOptions } from "../mcp/record-store.js";
import { isWorkspaceId, isWorkspaceMetadata, type WorkspaceMetadata } from "../mcp/workspace-record-registry.js";
import { parseArtifactEnvelope, type ArtifactEnvelope, type ExpectedArtifactContext } from "./artifact-envelope.js";
import {
  CACHE_KINDS,
  type CacheGetResult,
  type CacheKind,
  type CachePutOptions,
  type CachePutResult,
  type IncarnationCache,
  type JsonData,
} from "./incarnation-cache.js";

export const CACHE_POLICIES = ["metadata-only", "derived-content", "no-store"] as const;
export type CachePolicy = (typeof CACHE_POLICIES)[number];

export type PolicyDenial = "policy-no-store" | "policy-metadata-only" | "sensitive-input" | "workspace-excluded";

export type CachePolicyResolution =
  | { readonly status: "policy"; readonly policy: CachePolicy }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface CachePolicySource {
  resolve(workspaceId: string): Promise<CachePolicyResolution>;
}

export interface PolicyQuarantined {
  readonly status: "quarantined";
  readonly quarantinePath: string;
  readonly reason: string;
}

export type PolicyPutResult =
  | CachePutResult
  | { readonly status: "refused"; readonly reason: PolicyDenial }
  | PolicyQuarantined;

export type PolicyGetResult =
  | CacheGetResult
  | { readonly status: "miss"; readonly reason: PolicyDenial };

export interface PolicyCache {
  put(context: ExpectedArtifactContext, kind: CacheKind, envelope: ArtifactEnvelope, payload: JsonData, options?: CachePutOptions): Promise<PolicyPutResult>;
  get(context: ExpectedArtifactContext, kind: CacheKind, artifactId: string): Promise<PolicyGetResult | PolicyQuarantined>;
}

/** The own, string `cachePolicy` of a retention object when it names a known policy. */
export function readRetentionCachePolicy(retention: unknown): CachePolicy | undefined {
  if (typeof retention !== "object" || retention === null || Array.isArray(retention)) return undefined;
  if (!Object.hasOwn(retention, "cachePolicy")) return undefined;
  const value = (retention as Record<string, unknown>)["cachePolicy"];
  return (CACHE_POLICIES as readonly unknown[]).includes(value) ? (value as CachePolicy) : undefined;
}

export function createWorkspaceCachePolicySource(options: RecordStoreOptions): CachePolicySource {
  const store = createRecordStore(options);
  return {
    async resolve(workspaceId) {
      if (!isWorkspaceId(workspaceId)) throw new TypeError("Refusing workspace id that is not a typed workspace id");
      // The metadata record gates what is stored, so losing it must not read as absent.
      const result = await store.read(
        `workspaces/${workspaceId}/metadata.json`,
        (value): value is WorkspaceMetadata => isWorkspaceMetadata(value) && value.workspaceId === workspaceId,
        { failClosedOnQuarantine: true },
      );
      if (result.status === "quarantined") {
        return { status: "quarantined", quarantinePath: result.quarantinePath, reason: result.reason };
      }
      if (result.status === "absent") return { status: "policy", policy: "no-store" };
      return { status: "policy", policy: readRetentionCachePolicy(result.data.retention) ?? "no-store" };
    },
  };
}

function checkKind(kind: unknown): asserts kind is CacheKind {
  if (typeof kind !== "string" || !(CACHE_KINDS as readonly string[]).includes(kind)) {
    throw new RangeError(`Unknown cache kind: ${String(kind)}`);
  }
}

function checkContextIds(context: ExpectedArtifactContext): void {
  if (typeof context.workspaceId !== "string" || typeof context.incarnationId !== "string") {
    throw new TypeError("Workspace and incarnation IDs must be strings");
  }
}

function denial(policy: CachePolicy): PolicyDenial | undefined {
  if (policy === "no-store") return "policy-no-store";
  if (policy === "metadata-only") return "policy-metadata-only";
  return undefined;
}

function hasSensitiveInput(envelope: ArtifactEnvelope): boolean {
  return envelope.inputs.some((input) => isConfidentialPath(input.workspaceRelativePath));
}

export interface PolicyCacheOptions {
  readonly cache: IncarnationCache;
  readonly policies: CachePolicySource;
  /** G8.1: when given, an excluded workspace is neither served nor written; unreadable exclusions are reported as quarantined. */
  readonly exclusions?: ExclusionPolicy;
}

export function createPolicyCache(options: PolicyCacheOptions): PolicyCache {
  const { cache, policies, exclusions } = options;

  /** Undefined when the workspace may be served; otherwise the refusal or the quarantine to report. */
  async function excludedFor(workspaceId: string, operation: "cache-read" | "durable-write"): Promise<"excluded" | PolicyQuarantined | undefined> {
    if (exclusions === undefined) return undefined;
    const decision = await exclusions.decide({ workspaceId }, operation);
    if (decision.allowed) return undefined;
    if (decision.code === "WORKSPACE_EXCLUDED") return "excluded";
    return { status: "quarantined", quarantinePath: "exclusions/workspaces.json", reason: "exclusion registry unreadable" };
  }

  return {
    async put(context, kind, envelope, payload, putOptions) {
      checkKind(kind);
      checkContextIds(context);
      const blocked = await excludedFor(context.workspaceId, "durable-write");
      if (blocked === "excluded") return { status: "refused", reason: "workspace-excluded" };
      if (blocked !== undefined) return blocked;
      const resolved = await policies.resolve(context.workspaceId);
      if (resolved.status === "quarantined") return resolved;
      const denied = denial(resolved.policy);
      if (denied !== undefined) return { status: "refused", reason: denied };
      const parsed = parseArtifactEnvelope(envelope);
      if (!parsed.ok) throw new RangeError(`Invalid artifact envelope: ${parsed.reason}`);
      if (hasSensitiveInput(parsed.envelope)) return { status: "refused", reason: "sensitive-input" };
      // An exclude can land while the policy resolves: re-check immediately before the durable write.
      const after = await excludedFor(context.workspaceId, "durable-write");
      if (after === "excluded") return { status: "refused", reason: "workspace-excluded" };
      if (after !== undefined) return after;
      return cache.put(context, kind, parsed.envelope, payload, putOptions);
    },

    async get(context, kind, artifactId) {
      checkKind(kind);
      checkContextIds(context);
      const blocked = await excludedFor(context.workspaceId, "cache-read");
      if (blocked === "excluded") return { status: "miss", reason: "workspace-excluded" };
      if (blocked !== undefined) return blocked;
      const resolved = await policies.resolve(context.workspaceId);
      if (resolved.status === "quarantined") return resolved;
      const denied = denial(resolved.policy);
      if (denied !== undefined) return { status: "miss", reason: denied };
      const got = await cache.get(context, kind, artifactId);
      // An exclude can land while the artifact is read: re-check before serving it.
      if (got.status === "hit") {
        const after = await excludedFor(context.workspaceId, "cache-read");
        if (after === "excluded") return { status: "miss", reason: "workspace-excluded" };
        if (after !== undefined) return after;
      }
      if (got.status === "hit" && hasSensitiveInput(got.envelope)) return { status: "miss", reason: "sensitive-input" };
      return got;
    },
  };
}
