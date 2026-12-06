// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { checkRootRelativePath } from "../contracts/workspace-scope.js";
import {
  OpenedResourceRefusal,
  objectOnlyReceiptFields,
  type FileObjectHandle,
  type ObjectOnlyReceiptFields,
} from "../operations/opened-resource.js";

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
  | {
      readonly kind: "authorized-discovered-git-workspace";
      readonly rootId: string;
      readonly locator: DiscoveryCandidate;
    }
  | { readonly kind: "scoped-directory-workspace"; readonly rootId: string; readonly reason: ScopedReason }
  | { readonly kind: "object-only-operation"; readonly receipt: ObjectOnlyReceiptFields }
  | { readonly kind: "host-declared-workspace"; readonly workspaceId: string };

/** The most levels above the opened root a grant may authorize for metadata discovery. */
export const MAX_METADATA_ABOVE = 64;

/** A directory grant whose `metadataAbove` is not a whole number from 0 to MAX_METADATA_ABOVE. */
export class InvalidDiscoveryGrantError extends Error {
  public constructor(public readonly metadataAbove: unknown) {
    super(`metadataAbove must be an integer from 0 to ${String(MAX_METADATA_ABOVE)}; got ${String(metadataAbove)}`);
    this.name = "InvalidDiscoveryGrantError";
  }
}

function boundedMetadataAbove(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_METADATA_ABOVE) {
    throw new InvalidDiscoveryGrantError(value);
  }
  return value;
}

/** Candidates nearest-first: the requested directory up to the root, then granted levels above it. */
function candidatesFor(startPath: string | undefined, above: number): DiscoveryCandidate[] {
  const out: DiscoveryCandidate[] = [];
  if (startPath !== undefined) {
    const rejection = checkRootRelativePath(startPath);
    if (rejection !== null) {
      throw new OpenedResourceRefusal(
        "PATH_OUTSIDE_ROOT",
        `start path is not a valid root-relative path (${rejection})`,
      );
    }
    const segments = startPath.split("/");
    for (let length = segments.length; length > 0; length--) {
      out.push({ within: "root", path: segments.slice(0, length).join("/") });
    }
  }
  out.push({ within: "root", path: "" });
  for (let level = 1; level <= above; level++) out.push({ above: level });
  return out;
}

/**
 * Resolves an authorization to one workspace outcome. The probe is asked only
 * about candidates the grant authorizes, nearest first, and the first marker
 * decides. Nothing here consults a registry or the daemon's cwd.
 */
export async function resolveWorkspace(
  input: { readonly grant: DirectoryGrant | ObjectGrant; readonly startPath?: string },
  probe: DiscoveryProbe,
): Promise<WorkspaceResolution> {
  const { grant } = input;
  if (grant.kind === "file-object") {
    return { kind: "object-only-operation", receipt: objectOnlyReceiptFields(grant.handle) };
  }
  const above = boundedMetadataAbove(grant.metadataAbove);
  for (const candidate of candidatesFor(input.startPath, above)) {
    const marker = await probe.markerAt(candidate);
    if (marker === null) continue;
    if (marker.kind === "git-file" && marker.commonDir === "external" && grant.commonDirAccess !== true) {
      return {
        kind: "scoped-directory-workspace",
        rootId: grant.rootId,
        reason: "linked-worktree-common-dir-unauthorized",
      };
    }
    return { kind: "authorized-discovered-git-workspace", rootId: grant.rootId, locator: candidate };
  }
  return { kind: "scoped-directory-workspace", rootId: grant.rootId, reason: "no-repository-in-grant" };
}

/**
 * Workspaces the host declared, per holder. A declaration id resolves only for
 * its holder; a bare workspace id resolves to nothing. In memory by design: a
 * restart drops every declaration and the host must declare again.
 */
export class HostDeclarationTable {
  private readonly entries = new Map<string, { holder: string; workspaceId: string }>();

  constructor(private readonly ids: { next(): string }) {}

  declare(holder: string, workspaceId: string): string {
    const id = this.ids.next();
    if (this.entries.has(id)) {
      throw new OpenedResourceRefusal("DUPLICATE_HANDLE_ID", "id port reissued a live declaration id");
    }
    this.entries.set(id, { holder, workspaceId });
    return id;
  }

  resolve(holder: string, declarationId: string): WorkspaceResolution | null {
    const entry = this.entries.get(declarationId);
    if (entry?.holder !== holder) return null;
    return { kind: "host-declared-workspace", workspaceId: entry.workspaceId };
  }
}
