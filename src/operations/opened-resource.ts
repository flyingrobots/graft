// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { checkRootRelativePath } from "../contracts/workspace-scope.js";
import type { WorkspaceReadView } from "./workspace-read-view.js";

/**
 * Handle-backed resources: an opened root and an opened file object (G2.5).
 *
 * Some authorized operations have no workspace. A docs-only grant may hold a
 * directory without authority to discover the repository above it, and a
 * file-handle grant holds one object and nothing else. Both are served here by
 * holding what was opened, never by rediscovering it from a host path and
 * never by inventing a workspace to satisfy a receipt.
 *
 * Neither handle exposes a host path. The resource scope names only an opaque
 * id, so a receipt or diagnostic built from it cannot disclose the root or
 * its parent. Knowing an id grants nothing: ids resolve only through
 * `OpenedResourceTable` for the holder that opened them.
 *
 * Traversal beneath an opened root is delegated to a `BeneathRootOpener`. The
 * race-safe per-platform implementations are G2.6; until a platform has one,
 * `refusingBeneathRootOpener` fails closed rather than falling back to a
 * pathname read.
 */

export interface OpenedRootScope { readonly kind: "opened-root"; readonly rootId: string }
export interface FileObjectScope { readonly kind: "file-object"; readonly objectId: string }
export type OpenedResourceScope = OpenedRootScope | FileObjectScope;

export type OpenedResourceRefusalCode =
  | "PATH_OUTSIDE_ROOT"
  | "TRAVERSAL_UNSUPPORTED"
  | "SYMLINK_REFUSED"
  | "SPECIAL_FILE"
  | "MOUNT_CROSSING"
  | "TOO_LARGE"
  | "NOT_FOUND"
  | "OPEN_FAILED"
  | "ROOT_CHANGED"
  | "ROOT_CLOSED"
  | "DUPLICATE_HANDLE_ID";

/** A refused handle operation. Messages never carry host paths. */
export class OpenedResourceRefusal extends Error {
  constructor(
    readonly code: OpenedResourceRefusalCode,
    detail: string,
  ) {
    super(`opened resource refused (${code}): ${detail}`);
    this.name = "OpenedResourceRefusal";
  }
}

/**
 * Opens a file beneath a root that is already held open.
 *
 * Receives only a root-relative path that has passed lexical validation. An
 * implementation must still guarantee the opened object lies beneath the root
 * when components change during traversal (symlinks, mounts, renames); that
 * guarantee is G2.6. An implementation that cannot provide it must refuse.
 */
export interface BeneathRootOpener {
  openBeneath(relativePath: string): Promise<Uint8Array>;
  /**
   * Enumerates one directory beneath the root with the same containment
   * guarantee as `openBeneath` (G3.7). Optional: an opener without it cannot
   * serve a map, and the caller refuses with `TRAVERSAL_UNSUPPORTED`. The empty
   * string names the root itself.
   */
  listBeneath?(relativeDirectory: string): Promise<DirectoryListing>;
}

/** `other` is a symlink or any non-regular, non-directory entry: never followed or read. */
export type DirectoryEntryKind = "file" | "directory" | "other";

export interface DirectoryEntry {
  readonly name: string;
  readonly kind: DirectoryEntryKind;
}

/** One enumeration: entries sorted by name, and a digest of the directory's identity and entries. */
export interface DirectoryListing {
  readonly entries: readonly DirectoryEntry[];
  readonly watermark: string;
}

/** Reads an object that was opened when the handle was granted. It has no path. */
export interface OpenedObjectReader {
  readBytes(): Promise<Uint8Array>;
}

/** The opener for platforms without race-safe traversal: every read is refused. */
export function refusingBeneathRootOpener(): BeneathRootOpener {
  return {
    openBeneath: () => Promise.reject(new OpenedResourceRefusal(
      "TRAVERSAL_UNSUPPORTED",
      "no race-safe beneath-root traversal is available on this platform",
    )),
  };
}

/**
 * Lexical pre-check for a root-relative path, using the same validator as
 * scope normalization (G2.3). This is a floor, not the containment guarantee:
 * it refuses ambiguous or outside-naming spellings so the opener never sees
 * them. Race-safe containment is G2.6.
 */
function assertRootRelative(path: string): void {
  const rejection = checkRootRelativePath(path);
  if (rejection !== null) {
    throw new OpenedResourceRefusal(
      "PATH_OUTSIDE_ROOT",
      `path is not a valid root-relative path (${rejection})`,
    );
  }
}

/**
 * A directory held open on behalf of a grant. Implements `WorkspaceReadView`
 * so existing analysis can read through it with no workspace behind it.
 * Relative paths resolve against this root, never the daemon's cwd.
 */
export class OpenedRoot implements WorkspaceReadView {
  constructor(
    readonly rootId: string,
    private readonly opener: BeneathRootOpener,
  ) {}

  resourceScope(): OpenedRootScope {
    return { kind: "opened-root", rootId: this.rootId };
  }

  async readBytes(path: string): Promise<Uint8Array> {
    assertRootRelative(path);
    return this.opener.openBeneath(path);
  }

  /** Lists a directory beneath this root; "" is the root. Refuses if the opener cannot enumerate. */
  async listDirectory(directory: string): Promise<DirectoryListing> {
    if (directory !== "") assertRootRelative(directory);
    if (this.opener.listBeneath === undefined) {
      throw new OpenedResourceRefusal("TRAVERSAL_UNSUPPORTED", "this opener cannot enumerate directories");
    }
    return this.opener.listBeneath(directory);
  }
}

/** One file object held open on behalf of a grant. It cannot reach anything else. */
export class FileObjectHandle {
  constructor(
    readonly objectId: string,
    private readonly reader: OpenedObjectReader,
  ) {}

  resourceScope(): FileObjectScope {
    return { kind: "file-object", objectId: this.objectId };
  }

  readBytes(): Promise<Uint8Array> {
    return this.reader.readBytes();
  }
}

export interface ObjectOnlyReceiptFields {
  readonly resourceScope: FileObjectScope;
  readonly workspace: null;
  readonly workspaceView: null;
  readonly incarnation: null;
  readonly storage: { readonly registry: "none"; readonly cache: "memory" };
}

/** The receipt fields for an object-only operation: no workspace is invented. */
export function objectOnlyReceiptFields(handle: FileObjectHandle): ObjectOnlyReceiptFields {
  return {
    resourceScope: handle.resourceScope(),
    workspace: null,
    workspaceView: null,
    incarnation: null,
    storage: { registry: "none", cache: "memory" },
  };
}

/** Supplies opaque handle ids. Ids must not be derived from host paths. */
export interface OpenedResourceIdPort {
  next(kind: OpenedResourceScope["kind"]): string;
}

type OpenedResource = OpenedRoot | FileObjectHandle;

/**
 * The handles each holder has opened. A holder is an opaque session identity
 * (G2.1 authenticates it). An id resolves only for its holder, so learning an
 * id from a receipt or another session confers no access.
 */
export class OpenedResourceTable {
  private readonly entries = new Map<string, { holder: string; resource: OpenedResource }>();

  constructor(private readonly ids: OpenedResourceIdPort) {}

  openRoot(holder: string, opener: BeneathRootOpener): OpenedRoot {
    const root = new OpenedRoot(this.issue("opened-root"), opener);
    this.entries.set(root.rootId, { holder, resource: root });
    return root;
  }

  openObject(holder: string, reader: OpenedObjectReader): FileObjectHandle {
    const object = new FileObjectHandle(this.issue("file-object"), reader);
    this.entries.set(object.objectId, { holder, resource: object });
    return object;
  }

  resolve(holder: string, id: string): OpenedResource | null {
    const entry = this.entries.get(id);
    return entry?.holder === holder ? entry.resource : null;
  }

  /** Releases a handle. Returns false when the holder does not hold it. */
  release(holder: string, id: string): boolean {
    if (this.resolve(holder, id) === null) return false;
    return this.entries.delete(id);
  }

  private issue(kind: OpenedResourceScope["kind"]): string {
    const id = this.ids.next(kind);
    if (this.entries.has(id)) {
      throw new OpenedResourceRefusal("DUPLICATE_HANDLE_ID", "id port reissued a live handle id");
    }
    return id;
  }
}
