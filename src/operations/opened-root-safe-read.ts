import type { SafeReadOptions, SafeReadResult } from "./safe-read.js";
import type { OpenedRoot, OpenedRootScope } from "./opened-resource.js";
export interface OpenedRootReadBasis { readonly digest: string; readonly bytes: number }
export interface OpenedRootSafeReadResult {
  readonly read: SafeReadResult;
  readonly basis: OpenedRootReadBasis | null;
  readonly resourceScope: OpenedRootScope;
}
export function safeReadOpenedRoot(_r: OpenedRoot, _p: string, _o: SafeReadOptions): Promise<OpenedRootSafeReadResult> {
  return Promise.reject(new Error("not implemented"));
}
