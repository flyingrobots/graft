// Full-worktree scope enforcement for repo-local history bindings (G9.3).
//
// A repo-local binding is accepted only when its scope is proven equivalent to
// the whole worktree. The G2.4 algebra answers "unknown" for anything it cannot
// prove, and "unknown" is refused here (see
// docs/design/SURFACE_g9-3-full-worktree-scope.md).

import { relateScopes } from "./workspace-scope-algebra.js";
import { normalizeScopeDescriptor, type ScopeRejection } from "./workspace-scope.js";

export type RepoLocalScopeVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "INVALID_BINDING" | "PARTIAL_SCOPE" }
  | { readonly ok: false; readonly code: "INVALID_SCOPE"; readonly reason: ScopeRejection };

const FULL_WORKTREE = { root: "", include: ["**"], exclude: [] as string[] };
const KEYS = ["historyBindingId", "scope", "storage"];

const invalid: RepoLocalScopeVerdict = { ok: false, code: "INVALID_BINDING" };

/** Checks `{historyBindingId, storage, scope}`; the result shape is closed. */
export function checkRepoLocalBindingScope(binding: unknown): RepoLocalScopeVerdict {
  if (typeof binding !== "object" || binding === null || Array.isArray(binding)) return invalid;
  const record = binding as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== KEYS.length || keys.some((k, i) => k !== KEYS[i])) return invalid;
  const id = record["historyBindingId"];
  if (typeof id !== "string" || id === "") return invalid;
  const storage = record["storage"];
  if (storage !== "repo-local" && storage !== "graft-managed") return invalid;
  if (storage === "graft-managed") return { ok: true };
  const normalized = normalizeScopeDescriptor(record["scope"]);
  if (!normalized.ok) return { ok: false, code: "INVALID_SCOPE", reason: normalized.reason };
  return relateScopes(normalized.scope, FULL_WORKTREE) === "equivalent"
    ? { ok: true }
    : { ok: false, code: "PARTIAL_SCOPE" };
}
