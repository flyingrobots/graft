// G6.4 managed provider-store initialization.
// See docs/design/SURFACE_g6-4-provider-store-init.md.

import type { HistoryProvider } from "./history-binding.js";

export interface ProviderStoreRef {
  readonly workspaceId: string;
  readonly historyBindingId: string;
}
export interface ProviderStoreInput extends ProviderStoreRef {
  readonly historyStoreId: string;
  readonly provider: HistoryProvider;
}
export type ProviderStoreInitResult = { readonly status: "initialized" | "already-initialized" };
export type ProviderStoreValidation =
  | { readonly status: "absent" | "uninitialized" | "valid" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export class ProviderStoreMismatchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProviderStoreMismatchError";
  }
}

export interface ProviderStoreService {
  initialize(input: ProviderStoreInput): Promise<ProviderStoreInitResult>;
  validate(ref: ProviderStoreRef): Promise<ProviderStoreValidation>;
}

export function createProviderStoreService(_options: { readonly root: string }): ProviderStoreService {
  return {
    initialize: () => Promise.reject(new Error("not implemented")),
    validate: () => Promise.reject(new Error("not implemented")),
  };
}
