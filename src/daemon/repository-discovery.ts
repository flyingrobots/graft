// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import type { FileObjectHandle, ObjectOnlyReceiptFields } from "../operations/opened-resource.js";

export type GitMarker =
  | { readonly kind: "git-dir" }
  | { readonly kind: "git-file"; readonly commonDir: "inside-grant" | "external" };

export type DiscoveryCandidate =
  | { readonly within: "root"; readonly path: string }
  | { readonly above: number };

export interface DiscoveryProbe {
  markerAt(candidate: DiscoveryCandidate): Promise<GitMarker | null>;
}

export interface DirectoryGrant {
  readonly kind: "directory";
  readonly rootId: string;
  readonly metadataAbove?: number;
  readonly commonDirAccess?: boolean;
}

export interface ObjectGrant {
  readonly kind: "file-object";
  readonly handle: FileObjectHandle;
}

export type ScopedReason = "no-repository-in-grant" | "linked-worktree-common-dir-unauthorized";

export type WorkspaceResolution =
  | { readonly kind: "authorized-discovered-git-workspace"; readonly locator: DiscoveryCandidate }
  | { readonly kind: "scoped-directory-workspace"; readonly rootId: string; readonly reason: ScopedReason }
  | { readonly kind: "object-only-operation"; readonly receipt: ObjectOnlyReceiptFields }
  | { readonly kind: "host-declared-workspace"; readonly workspaceId: string };

export function resolveWorkspace(
  _input: { readonly grant: DirectoryGrant | ObjectGrant; readonly startPath?: string },
  _probe: DiscoveryProbe,
): Promise<WorkspaceResolution> {
  return Promise.reject(new Error("not implemented"));
}

export class HostDeclarationTable {
  constructor(_ids: { next(): string }) {}
  declare(_holder: string, _workspaceId: string): string {
    throw new Error("not implemented");
  }
  resolve(_holder: string, _declarationId: string): WorkspaceResolution | null {
    throw new Error("not implemented");
  }
}
