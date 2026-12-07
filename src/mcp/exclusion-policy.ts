// G8.1 exclusion matching and precedence. See docs/design/SURFACE_g8-1-exclusion-matching-precedence.md.

import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { ExclusionRegistryQuarantinedError, type RecordRepositories } from "./record-repositories.js";

/** Operations the contract lets an excluded workspace keep serving. */
export const ALLOWED_WHILE_EXCLUDED = ["ephemeral-read", "status", "plan", "explicit-deletion"] as const;
/** Operations an exclusion blocks: durable serving, durable writes and background work. */
export const BLOCKED_WHILE_EXCLUDED = [
  "cache-read", "historical-query", "durable-write", "background-maintenance", "automatic-prune",
] as const;

export type ExclusionOperation = (typeof ALLOWED_WHILE_EXCLUDED)[number] | (typeof BLOCKED_WHILE_EXCLUDED)[number];
export type ExclusionStatus = "allowed" | "excluded";
export type ExclusionDenialCode = "WORKSPACE_EXCLUDED" | "EXCLUSION_UNREADABLE" | "UNKNOWN_OPERATION";

export type ExclusionDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: ExclusionDenialCode };

/** A workspace location, optionally narrowed to a descendant view or history binding. */
export interface ExclusionTarget {
  readonly workspaceId: string;
  readonly viewId?: string;
  readonly historyBindingId?: string;
}

export interface ExclusionPolicy {
  /** Whether the target's workspace location is excluded. Throws when the registry is unreadable. */
  status(target: ExclusionTarget): Promise<ExclusionStatus>;
  decide(target: ExclusionTarget, operation: ExclusionOperation): Promise<ExclusionDecision>;
}

function ownField(input: unknown, field: string): unknown {
  if (typeof input !== "object" || input === null || !Object.hasOwn(input, field)) return undefined;
  return (input as Record<string, unknown>)[field];
}

function typed(value: unknown, kind: IdKind, label: string): string {
  if (typeof value !== "string") throw new TypeError(`Invalid ${label} ID`);
  try { decodeTypedId(value, kind); } catch { throw new TypeError(`Invalid ${label} ID`); }
  return value;
}

/** Copy and validate the target once; descendants only name which part is asked about. */
function parseTarget(input: unknown): string {
  const workspaceId = typed(ownField(input, "workspaceId"), "workspace", "workspace");
  const viewId = ownField(input, "viewId");
  if (viewId !== undefined) typed(viewId, "view", "view");
  const bindingId = ownField(input, "historyBindingId");
  if (bindingId !== undefined) typed(bindingId, "historyBinding", "history binding");
  return workspaceId;
}

const isBlocked = (op: unknown): boolean => (BLOCKED_WHILE_EXCLUDED as readonly unknown[]).includes(op);
const isAllowed = (op: unknown): boolean => (ALLOWED_WHILE_EXCLUDED as readonly unknown[]).includes(op);

export function createExclusionPolicy(repos: Pick<RecordRepositories, "exclusions">): ExclusionPolicy {
  async function excludedIds(): Promise<ReadonlySet<string>> {
    const result = await repos.exclusions.get();
    if (result.status === "quarantined") throw new ExclusionRegistryQuarantinedError(result.quarantinePath, result.reason);
    return new Set(result.status === "ok" ? result.data.excludedWorkspaceIds : []);
  }

  return {
    async status(target) {
      const workspaceId = parseTarget(target);
      return (await excludedIds()).has(workspaceId) ? "excluded" : "allowed";
    },
    async decide(target, operation) {
      const workspaceId = parseTarget(target);
      if (isAllowed(operation)) return { allowed: true };
      if (!isBlocked(operation)) return { allowed: false, code: "UNKNOWN_OPERATION" };
      try {
        return (await excludedIds()).has(workspaceId)
          ? { allowed: false, code: "WORKSPACE_EXCLUDED" }
          : { allowed: true };
      } catch (error: unknown) {
        if (error instanceof ExclusionRegistryQuarantinedError) return { allowed: false, code: "EXCLUSION_UNREADABLE" };
        throw error;
      }
    },
  };
}
