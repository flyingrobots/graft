// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { sha256Hex } from "../contracts/sha256.js";
import type { GovernorDepth } from "../policy/types.js";
import type { JumpEntry, OutlineEntry } from "../parser/types.js";
import { FileObjectHandle, OpenedResourceRefusal, type FileObjectScope } from "./opened-resource.js";
import { safeRead, type SafeReadOptions, type SafeReadResult } from "./safe-read.js";
import { observeFile } from "./workspace-read-view.js";

/**
 * An object has no name, so policy sees this fixed label. Name-based policy
 * (graftignore, banned names, extension-driven outlines) therefore cannot
 * apply; size, binary and encoding policy still do.
 */
const OBJECT_LABEL = "file-object";

/** A refused read carries the code and nothing else; a delivered one adds only these fields. */
export interface FileObjectRead {
  readonly projection: SafeReadResult["projection"];
  readonly reason: string;
  readonly content?: string;
  readonly outline?: OutlineEntry[];
  readonly jumpTable?: JumpEntry[];
  readonly estimatedBytesAvoided?: number;
  readonly next?: string[];
  readonly actual?: { readonly lines: number; readonly bytes: number };
  readonly thresholds?: { readonly lines: number; readonly bytes: number };
  readonly sessionDepth?: GovernorDepth;
}

export interface FileObjectReadBasis {
  readonly digest: string;
  readonly bytes: number;
}

export interface FileObjectSafeReadResult {
  readonly read: FileObjectRead;
  /** Null unless the projection delivered content or an outline. */
  readonly basis: FileObjectReadBasis | null;
  readonly resourceScope: FileObjectScope;
}

export type FileObjectSafeReadOptions = Omit<SafeReadOptions, "policyPath">;

/** Deep copy of plain data produced by our own parser and policy. */
function plain<T>(value: T): T {
  return structuredClone(value);
}

function project(source: SafeReadResult): FileObjectRead {
  const read: { -readonly [K in keyof FileObjectRead]: FileObjectRead[K] } = {
    projection: source.projection,
    reason: source.reason,
  };
  if (source.content !== undefined) read.content = source.content;
  if (source.outline !== undefined) read.outline = plain(source.outline);
  if (source.jumpTable !== undefined) read.jumpTable = plain(source.jumpTable);
  if (source.estimatedBytesAvoided !== undefined) read.estimatedBytesAvoided = source.estimatedBytesAvoided;
  if (source.next !== undefined) read.next = [...source.next];
  if (source.actual !== undefined) read.actual = { lines: source.actual.lines, bytes: source.actual.bytes };
  if (source.thresholds !== undefined) read.thresholds = { lines: source.thresholds.lines, bytes: source.thresholds.bytes };
  if (source.sessionDepth !== undefined) read.sessionDepth = source.sessionDepth;
  return read;
}

/**
 * `safe_read` for an authorized file object.
 *
 * The object is observed exactly once; policy, projection and the basis all
 * derive from that observation. Reader refusals become refused results that
 * carry only the code, so nothing about withheld bytes is disclosed. Any other
 * failure is a bug and propagates.
 */
export async function safeReadFileObject(
  handle: FileObjectHandle,
  options: FileObjectSafeReadOptions,
): Promise<FileObjectSafeReadResult> {
  const resourceScope = handle.resourceScope();
  let observed;
  try {
    observed = await observeFile({ readBytes: () => handle.readBytes() }, OBJECT_LABEL);
  } catch (error) {
    if (!(error instanceof OpenedResourceRefusal)) throw error;
    return { read: { projection: "refused", reason: error.code }, basis: null, resourceScope };
  }
  const safeOptions: SafeReadOptions = { ...options, policyPath: undefined };
  const source = await safeRead(observed, safeOptions);
  const delivered = source.projection === "content" || source.projection === "outline";
  const read = project(source);
  return {
    read,
    basis: delivered
      ? { digest: `sha256:${sha256Hex(observed.bytes)}`, bytes: observed.bytes.byteLength }
      : null,
    resourceScope,
  };
}
