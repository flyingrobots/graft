// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { sha256Hex } from "../contracts/sha256.js";
import { evaluatePolicy } from "../policy/evaluate.js";
import { RefusedResult } from "../policy/types.js";
import type { JumpEntry, OutlineEntry } from "../parser/types.js";
import { fileOutline } from "./file-outline.js";
import { OpenedResourceRefusal, type OpenedRoot, type OpenedRootScope } from "./opened-resource.js";
import type { OpenedRootReadBasis } from "./opened-root-safe-read.js";
import type { SafeReadOptions } from "./safe-read.js";
import { observedActual, observeFile, type ObservedFile } from "./workspace-read-view.js";

/** Plain-data outline entry: named fields only, every field always present. */
export interface OutlineNode {
  readonly kind: string;
  readonly name: string;
  readonly exported: boolean;
  readonly signature: string | null;
  readonly children: readonly OutlineNode[];
}

export interface JumpNode {
  readonly symbol: string;
  readonly kind: string;
  readonly start: number;
  readonly end: number;
}

/**
 * A current-snapshot outline. `outline` and `basis` are populated only when
 * `projection` is `outline`, which implies `stable`: symbols are never
 * reported for bytes a second observation did not confirm.
 */
export interface OpenedRootOutlineResult {
  readonly source: "current-snapshot";
  readonly resourceScope: OpenedRootScope;
  readonly path: string;
  readonly projection: "outline" | "refused" | "error" | "unstable";
  readonly reason: string;
  readonly outline: readonly OutlineNode[];
  readonly jumpTable: readonly JumpNode[];
  readonly partial: boolean;
  readonly basis: OpenedRootReadBasis | null;
  readonly stable: boolean;
}

function node(entry: OutlineEntry): OutlineNode {
  return {
    kind: entry.kind,
    name: entry.name,
    exported: entry.exported,
    signature: entry.signature ?? null,
    children: (entry.children ?? []).map(node),
  };
}

const jump = (entry: JumpEntry): JumpNode => ({ symbol: entry.symbol, kind: entry.kind, start: entry.start, end: entry.end });

const digestOf = (file: ObservedFile): string => `sha256:${sha256Hex(file.bytes)}`;

/**
 * Parser outline for a path beneath an opened root.
 *
 * The first observation drives policy, decoding, the outline and the basis, so
 * they describe one version of the file. A second observation then confirms
 * the bytes did not change; a difference, or a second observation that now
 * refuses, reports the read as unstable with nothing from the first. There is
 * no retry. Opener refusals become refused results carrying only the code; any
 * other failure is a bug and propagates.
 */
export async function outlineOpenedRoot(
  root: OpenedRoot,
  path: string,
  options: SafeReadOptions,
): Promise<OpenedRootOutlineResult> {
  const resourceScope = root.resourceScope();
  const none = (projection: OpenedRootOutlineResult["projection"], reason: string): OpenedRootOutlineResult => ({
    source: "current-snapshot", resourceScope, path, projection, reason, outline: [], jumpTable: [], partial: false,
    basis: null, stable: false,
  });
  let first: ObservedFile;
  try {
    first = await observeFile(root, path);
  } catch (error) {
    if (!(error instanceof OpenedResourceRefusal)) throw error;
    return none(error.code === "NOT_FOUND" ? "error" : "refused", error.code);
  }
  const { lines, bytes } = observedActual(first);
  const policy = evaluatePolicy(
    { path: options.policyPath ?? path, lines, bytes },
    { graftignorePatterns: options.graftignorePatterns },
  );
  if (policy instanceof RefusedResult) return none("refused", policy.reason);
  if (first.utf8 === null) return none("refused", "INVALID_UTF8");
  const extracted = await fileOutline(first, { proseProjector: options.proseProjector });
  if (extracted.reason !== undefined) return none("refused", extracted.reason);

  let second: ObservedFile;
  try {
    second = await observeFile(root, path);
  } catch (error) {
    if (!(error instanceof OpenedResourceRefusal)) throw error;
    return none("unstable", "CHANGED_DURING_READ");
  }
  const digest = digestOf(first);
  if (digestOf(second) !== digest) return none("unstable", "CHANGED_DURING_READ");
  return {
    source: "current-snapshot",
    resourceScope,
    path,
    projection: "outline",
    reason: policy.reason,
    outline: extracted.outline.map(node),
    jumpTable: extracted.jumpTable.map(jump),
    partial: extracted.partial === true,
    basis: { digest, bytes: first.bytes.byteLength },
    stable: true,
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

function isNode(value: unknown): boolean {
  return exactly(value, ["kind", "name", "exported", "signature", "children"])
    && isString(value["kind"]) && isString(value["name"]) && typeof value["exported"] === "boolean"
    && (value["signature"] === null || isString(value["signature"]))
    && Array.isArray(value["children"]) && value["children"].every(isNode);
}

function isJump(value: unknown): boolean {
  return exactly(value, ["symbol", "kind", "start", "end"])
    && isString(value["symbol"]) && isString(value["kind"])
    && typeof value["start"] === "number" && typeof value["end"] === "number";
}

/** Strict guard for an outline result: no unknown or inherited fields, string ids, closed nested shapes. */
export function isOpenedRootOutlineResult(value: unknown): value is OpenedRootOutlineResult {
  if (!exactly(value, [
    "source", "resourceScope", "path", "projection", "reason", "outline", "jumpTable", "partial", "basis", "stable",
  ])) return false;
  const scope = value["resourceScope"];
  const basis = value["basis"];
  const projection = value["projection"];
  const delivered = projection === "outline";
  return value["source"] === "current-snapshot"
    && exactly(scope, ["kind", "rootId"]) && scope["kind"] === "opened-root" && isString(scope["rootId"])
    && isString(value["path"])
    && (projection === "outline" || projection === "refused" || projection === "error" || projection === "unstable")
    && isString(value["reason"])
    && Array.isArray(value["outline"]) && value["outline"].every(isNode)
    && Array.isArray(value["jumpTable"]) && value["jumpTable"].every(isJump)
    && typeof value["partial"] === "boolean"
    && value["stable"] === delivered
    && (delivered
      ? exactly(basis, ["digest", "bytes"]) && isString(basis["digest"]) && typeof basis["bytes"] === "number"
      : basis === null && value["outline"].length === 0 && value["jumpTable"].length === 0);
}
