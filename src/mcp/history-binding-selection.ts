import type { HistoryBinding, HistoryBindingService } from "./history-binding.js";
import type { RecordRepositories } from "./record-repositories.js";

export interface BindingSelectionRequest {
  readonly workspaceId: string;
  readonly historyBindingId?: string | undefined;
  readonly trackingScopeId?: string | undefined;
  readonly scope?: unknown;
}

export type BindingSelection =
  | { readonly status: "none" };

export interface BindingSelector {
  select(request: BindingSelectionRequest): Promise<BindingSelection>;
}

export function createBindingSelector(
  _repos: RecordRepositories,
  _bindings: HistoryBindingService,
  _options: { readonly canSee?: (binding: HistoryBinding) => boolean } = {},
): BindingSelector {
  return { select: async () => ({ status: "none" }) };
}
