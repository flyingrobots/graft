// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { sha256Hex } from "../contracts/sha256.js";
import {
  OpenedResourceRefusal,
  type DirectoryListing,
  type OpenedResourceRefusalCode,
  type OpenedRoot,
  type OpenedRootScope,
} from "./opened-resource.js";
import { safeReadOpenedRoot, type OpenedRootSafeReadResult } from "./opened-root-safe-read.js";
import type { SafeReadOptions } from "./safe-read.js";

/** Bounds for one map. Hitting one stops the walk and is reported, never hidden. */
export interface MapLimits {
  /** Subdirectory levels descended below the mapped directory. Default 16. */
  readonly maxDepth?: number;
  /** Entries examined across all directories. Default 5000. */
  readonly maxEntries?: number;
  /** Files read. Default 2000. */
  readonly maxFiles?: number;
}

export type MapTruncation = "depth" | "entries" | "files";

export interface MappedFile {
  readonly path: string;
  readonly read: OpenedRootSafeReadResult["read"];
  readonly basis: OpenedRootSafeReadResult["basis"];
}

export interface MappedDirectory {
  readonly path: string;
  readonly watermark: string;
}

/** An entry or subdirectory not mapped: a symlink or special file, or a directory the opener refused. */
export interface SkippedEntry {
  readonly path: string;
  readonly reason: string;
}

/**
 * A current-snapshot map: what one walk observed, not a durable or historical
 * fact. `stable` is true only when every directory enumerated again after the
 * walk had the same watermark; otherwise `unstable` names the ones that moved.
 */
export interface OpenedRootMapResult {
  readonly source: "current-snapshot";
  readonly resourceScope: OpenedRootScope;
  readonly directory: string;
  readonly refusal: OpenedResourceRefusalCode | null;
  readonly files: readonly MappedFile[];
  readonly directories: readonly MappedDirectory[];
  readonly skipped: readonly SkippedEntry[];
  /** Digest of every directory watermark, in path order. */
  readonly watermark: string;
  readonly stable: boolean;
  readonly unstable: readonly string[];
  readonly truncated: MapTruncation | null;
}

const DEFAULTS = { maxDepth: 16, maxEntries: 5000, maxFiles: 2000 } as const;

const join = (directory: string, name: string): string => (directory === "" ? name : `${directory}/${name}`);
const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function aggregate(directories: readonly MappedDirectory[]): string {
  const text = directories.map((d) => `${d.path}\0${d.watermark}`).join("\n");
  return `sha256:${sha256Hex(new TextEncoder().encode(text))}`;
}

async function listOrRefusal(root: OpenedRoot, directory: string): Promise<DirectoryListing | OpenedResourceRefusalCode> {
  try {
    return await root.listDirectory(directory);
  } catch (error) {
    if (error instanceof OpenedResourceRefusal) return error.code;
    throw error;
  }
}

/**
 * Maps a directory beneath an opened root: breadth first in sorted order, each
 * file read once by the same path `safe_read` uses, and every directory
 * enumerated a second time afterwards so a change during the walk is reported
 * instead of passed off as a coherent snapshot. Nothing is cached or written.
 * Refusals of the mapped directory itself become a refused result carrying
 * only the code; any other failure is a bug and propagates.
 */
export async function mapOpenedRoot(
  root: OpenedRoot,
  directory: string,
  options: SafeReadOptions,
  limits: MapLimits = {},
): Promise<OpenedRootMapResult> {
  const maxDepth = limits.maxDepth ?? DEFAULTS.maxDepth;
  const maxEntries = limits.maxEntries ?? DEFAULTS.maxEntries;
  const maxFiles = limits.maxFiles ?? DEFAULTS.maxFiles;
  const resourceScope = root.resourceScope();
  const empty = (refusal: OpenedResourceRefusalCode | null): OpenedRootMapResult => ({
    source: "current-snapshot", resourceScope, directory, refusal, files: [], directories: [], skipped: [],
    watermark: aggregate([]), stable: false, unstable: [], truncated: null,
  });

  const files: MappedFile[] = [];
  const directories: MappedDirectory[] = [];
  const skipped: SkippedEntry[] = [];
  let truncated: MapTruncation | null = null;
  let examined = 0;

  const queue: { readonly path: string; readonly depth: number }[] = [{ path: directory, depth: 0 }];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const listing = await listOrRefusal(root, next.path);
    if (typeof listing === "string") {
      if (next.path === directory) return empty(listing);
      skipped.push({ path: next.path, reason: listing });
      continue;
    }
    directories.push({ path: next.path, watermark: listing.watermark });
    for (const entry of listing.entries) {
      if (examined >= maxEntries) { truncated ??= "entries"; break; }
      examined += 1;
      const path = join(next.path, entry.name);
      if (entry.kind === "other") {
        skipped.push({ path, reason: "not-regular" });
      } else if (entry.kind === "directory") {
        if (next.depth >= maxDepth) truncated ??= "depth";
        else queue.push({ path, depth: next.depth + 1 });
      } else if (files.length >= maxFiles) {
        truncated ??= "files";
      } else {
        const { read, basis } = await safeReadOpenedRoot(root, path, options);
        files.push({ path, read, basis });
      }
    }
  }

  const unstable: string[] = [];
  for (const listed of directories) {
    const again = await listOrRefusal(root, listed.path);
    if (typeof again === "string" || again.watermark !== listed.watermark) unstable.push(listed.path);
  }
  directories.sort((a, b) => byPath(a.path, b.path));
  files.sort((a, b) => byPath(a.path, b.path));
  skipped.sort((a, b) => byPath(a.path, b.path));
  return {
    source: "current-snapshot", resourceScope, directory, refusal: null, files, directories, skipped,
    watermark: aggregate(directories), stable: unstable.length === 0, unstable: unstable.sort(byPath), truncated,
  };
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isPlain(value)) return false;
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((key, i) => key === want[i]);
}

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const REFUSALS: readonly string[] = [
  "PATH_OUTSIDE_ROOT", "TRAVERSAL_UNSUPPORTED", "SYMLINK_REFUSED", "SPECIAL_FILE", "MOUNT_CROSSING", "TOO_LARGE",
  "NOT_FOUND", "OPEN_FAILED", "ROOT_CHANGED", "ROOT_CLOSED", "DUPLICATE_HANDLE_ID",
] satisfies OpenedResourceRefusalCode[];

function isMappedFile(value: unknown): boolean {
  if (!exactly(value, ["path", "read", "basis"])) return false;
  const basis = value["basis"];
  return isString(value["path"]) && isPlain(value["read"]) && isString(value["read"]["path"])
    && (basis === null || (exactly(basis, ["digest", "bytes"]) && isString(basis["digest"]) && typeof basis["bytes"] === "number"));
}

/** Strict guard for a map result: no unknown or inherited fields, string ids and paths. */
export function isOpenedRootMapResult(value: unknown): value is OpenedRootMapResult {
  if (!exactly(value, [
    "source", "resourceScope", "directory", "refusal", "files", "directories", "skipped", "watermark", "stable",
    "unstable", "truncated",
  ])) return false;
  const scope = value["resourceScope"];
  const { files, directories, skipped, refusal, truncated } = value;
  return value["source"] === "current-snapshot"
    && exactly(scope, ["kind", "rootId"]) && scope["kind"] === "opened-root" && isString(scope["rootId"])
    && isString(value["directory"])
    && (refusal === null || (isString(refusal) && REFUSALS.includes(refusal)))
    && Array.isArray(files) && files.every(isMappedFile)
    && Array.isArray(directories)
    && directories.every((d) => exactly(d, ["path", "watermark"]) && isString(d["path"]) && isString(d["watermark"]))
    && Array.isArray(skipped)
    && skipped.every((s) => exactly(s, ["path", "reason"]) && isString(s["path"]) && isString(s["reason"]))
    && isString(value["watermark"])
    && typeof value["stable"] === "boolean"
    && isStrings(value["unstable"])
    && (truncated === null || truncated === "depth" || truncated === "entries" || truncated === "files");
}
