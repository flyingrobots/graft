// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { sha256Hex } from "../contracts/sha256.js";
import { safeRead, type SafeReadOptions, type SafeReadResult } from "./safe-read.js";
import { OpenedResourceRefusal, type OpenedRoot, type OpenedRootScope } from "./opened-resource.js";
import { observeFile } from "./workspace-read-view.js";

/** Identity of the exact bytes one read observed. */
export interface OpenedRootReadBasis {
  readonly digest: string;
  readonly bytes: number;
}

export interface OpenedRootSafeReadResult {
  readonly read: SafeReadResult;
  /**
   * Null unless the projection delivered content or an outline. A refused read
   * must not reveal the digest or size of bytes policy withheld.
   */
  readonly basis: OpenedRootReadBasis | null;
  readonly resourceScope: OpenedRootScope;
}

/**
 * `safe_read` for a path beneath an opened root.
 *
 * The file is observed exactly once through the root's opener; policy,
 * projection and the basis all derive from that one observation, so they
 * cannot describe different versions of a file that changes during the read.
 * Opener refusals become refused results carrying only the code. Any other
 * failure is a bug and propagates.
 */
export async function safeReadOpenedRoot(
  root: OpenedRoot,
  path: string,
  options: SafeReadOptions,
): Promise<OpenedRootSafeReadResult> {
  const resourceScope = root.resourceScope();
  let observed;
  try {
    observed = await observeFile(root, path);
  } catch (error) {
    if (!(error instanceof OpenedResourceRefusal)) throw error;
    const missing = error.code === "NOT_FOUND";
    return {
      read: { path, projection: missing ? "error" : "refused", reason: error.code },
      basis: null,
      resourceScope,
    };
  }
  const read = await safeRead(observed, options);
  const delivered = read.projection === "content" || read.projection === "outline";
  return {
    read,
    basis: delivered
      ? { digest: `sha256:${sha256Hex(observed.bytes)}`, bytes: observed.bytes.byteLength }
      : null,
    resourceScope,
  };
}
