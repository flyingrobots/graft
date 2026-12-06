import { decodeTypedId } from "../identity/id-codec.js";
import { relateScopes } from "../contracts/workspace-scope-algebra.js";
import { normalizeScopeDescriptor } from "../contracts/workspace-scope.js";
import type { HistoryBinding, HistoryBindingService, HistoryQueryResult } from "./history-binding.js";
import type { RecordRepositories } from "./record-repositories.js";

export interface BindingSelectionRequest {
  readonly workspaceId: string;
  readonly historyBindingId?: string | undefined;
  readonly trackingScopeId?: string | undefined;
  readonly scope?: unknown;
}

export type SelectionRule = "explicit" | "exact" | "superior";

export interface BindingCandidate {
  readonly historyBindingId: string;
  readonly trackingScopeId: string;
}

export type BindingSelection =
  | { readonly status: "selected"; readonly rule: SelectionRule; readonly stale: boolean; readonly binding: HistoryBinding }
  | { readonly status: "ambiguous"; readonly code: "HISTORY_BINDING_AMBIGUOUS"; readonly candidates: readonly BindingCandidate[] }
  | { readonly status: "unavailable"; readonly code: "HISTORY_UNAVAILABLE" | "HISTORY_CORRUPT" }
  | { readonly status: "none" };

export interface BindingSelector {
  select(request: BindingSelectionRequest): Promise<BindingSelection>;
}

const REQUEST_KEYS = new Set(["workspaceId", "historyBindingId", "trackingScopeId", "scope"]);

const UNAVAILABLE: BindingSelection = { status: "unavailable", code: "HISTORY_UNAVAILABLE" };
const CORRUPT: BindingSelection = { status: "unavailable", code: "HISTORY_CORRUPT" };
const NONE: BindingSelection = { status: "none" };

interface Entry {
  readonly binding: HistoryBinding;
  readonly usable: boolean;
  readonly frozen: boolean;
  readonly corrupt: boolean;
}

function entryOf(result: HistoryQueryResult): Entry | "gone" | "quarantined" {
  switch (result.status) {
    case "absent": return "gone";
    case "quarantined": return "quarantined";
    case "readable": return { binding: result.binding, usable: true, frozen: result.frozen, corrupt: false };
    case "unavailable": return { binding: result.binding, usable: false, frozen: true, corrupt: false };
    case "corrupt": return { binding: result.binding, usable: false, frozen: true, corrupt: true };
  }
}

const sole = (list: readonly Entry[]): Entry | undefined => (list.length === 1 ? list[0] : undefined);

export function createBindingSelector(
  repos: RecordRepositories,
  bindings: HistoryBindingService,
  options: { readonly canSee?: (binding: HistoryBinding) => boolean } = {},
): BindingSelector {
  const canSee = options.canSee ?? (() => true);

  const chosen = (rule: SelectionRule, entry: Entry): BindingSelection => {
    if (!canSee(entry.binding)) return NONE;
    if (!entry.usable) return entry.corrupt ? CORRUPT : UNAVAILABLE;
    return { status: "selected", rule, stale: entry.frozen, binding: entry.binding };
  };

  const ambiguous = (entries: readonly Entry[]): BindingSelection => ({
    status: "ambiguous",
    code: "HISTORY_BINDING_AMBIGUOUS",
    candidates: entries.filter((e) => canSee(e.binding)).map((e) => ({
      historyBindingId: e.binding.historyBindingId,
      trackingScopeId: e.binding.trackingScopeId,
    })),
  });

  return {
    async select(request) {
      for (const key of Object.keys(request)) {
        if (!REQUEST_KEYS.has(key)) throw new Error(`Unknown selection field: ${key}`);
      }
      // An inherited field is invisible to Object.keys but readable below: refuse it.
      for (const key of REQUEST_KEYS) {
        if (key in request && !Object.hasOwn(request, key)) throw new Error(`Inherited selection field: ${key}`);
      }
      decodeTypedId(request.workspaceId, "workspace");
      if (request.historyBindingId === undefined && request.scope === undefined) {
        throw new Error("Selection needs an explicit binding or a scope");
      }
      let scope: ReturnType<typeof normalizeScopeDescriptor> | undefined;
      if (request.scope !== undefined) {
        scope = normalizeScopeDescriptor(request.scope);
        if (!scope.ok) throw new Error("Selection scope is invalid");
      }

      // Rule 1: an explicit binding wins and never falls through to another.
      if (request.historyBindingId !== undefined) {
        const entry = entryOf(await bindings.query({
          workspaceId: request.workspaceId, historyBindingId: request.historyBindingId,
        }));
        if (entry === "gone") return NONE;
        if (entry === "quarantined") return CORRUPT;
        return chosen("explicit", entry);
      }

      const entries: Entry[] = [];
      const listing = await repos.historyBindingIds(request.workspaceId);
      let quarantined = listing.quarantined.length > 0;
      for (const id of listing.ids) {
        const entry = entryOf(await bindings.query({ workspaceId: request.workspaceId, historyBindingId: id }));
        if (entry === "gone") continue;
        if (entry === "quarantined") quarantined = true;
        else entries.push(entry);
      }
      // Reading moves an untrusted record aside, so list again to see what was quarantined meanwhile.
      quarantined = quarantined || (await repos.historyBindingIds(request.workspaceId)).quarantined.length > 0;
      // A record that cannot be read could have changed the answer: fail closed.
      if (quarantined) return CORRUPT;

      // Rule 2: exact match, by tracking scope or by provably equivalent scope.
      const exact = entries.filter((e) =>
        (request.trackingScopeId !== undefined && e.binding.trackingScopeId === request.trackingScopeId)
        || (scope?.ok === true && relateScopes(e.binding.scope, scope.scope) === "equivalent"));
      const onlyExact = sole(exact);
      if (onlyExact !== undefined) return chosen("exact", onlyExact);
      if (exact.length > 1) return ambiguous(exact);

      // Rule 3: the uniquely narrowest binding that provably contains the request.
      if (scope?.ok !== true) return NONE;
      const superior = entries.filter((e) => relateScopes(e.binding.scope, scope.scope) === "contains");
      if (superior.length === 0) return NONE;
      const onlySuperior = sole(superior);
      if (onlySuperior !== undefined) return chosen("superior", onlySuperior);
      const narrowest = superior.filter((e) =>
        superior.every((o) => o === e || relateScopes(e.binding.scope, o.binding.scope) === "contained-by"));
      const onlyNarrowest = sole(narrowest);
      if (onlyNarrowest !== undefined) return chosen("superior", onlyNarrowest);
      return ambiguous(superior);
    },
  };
}
