// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { sha256Hex } from "../contracts/sha256.js";
import { evaluatePolicy } from "../policy/evaluate.js";
import { RefusedResult } from "../policy/types.js";
import { OpenedResourceRefusal, type OpenedRoot, type OpenedRootScope } from "./opened-resource.js";
import type { OpenedRootReadBasis } from "./opened-root-safe-read.js";
import { readRange } from "./read-range.js";
import type { SafeReadOptions } from "./safe-read.js";
import { observedActual, observeFile, type ObservedFile } from "./workspace-read-view.js";

/** A 1-based inclusive line range. */
export interface LineRange {
  readonly start: number;
  readonly end: number;
}

/**
 * A current-snapshot line range. Content, line numbers and `basis` are
 * populated only when `projection` is `range`, which implies `stable`: lines
 * are never returned for bytes a second observation did not confirm.
 */
export interface OpenedRootRangeResult {
  readonly source: "current-snapshot";
  readonly resourceScope: OpenedRootScope;
  readonly path: string;
  readonly projection: "range" | "refused" | "error" | "unstable";
  readonly reason: string;
  readonly content: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly truncated: boolean;
  readonly clipped: boolean;
  readonly basis: OpenedRootReadBasis | null;
  readonly stable: boolean;
}

const digestOf = (file: ObservedFile): string => `sha256:${sha256Hex(file.bytes)}`;

/**
 * Bounded line range for a path beneath an opened root.
 *
 * The caller's range is read once into locals and validated before anything is
 * opened. The first observation drives policy, decoding, the cut and the
 * basis, so they describe one version of the file. A second observation then
 * confirms the bytes did not change; a difference, or a second observation
 * that now refuses, reports the read as unstable with nothing from the first.
 * There is no retry. Opener refusals become refused results carrying only the
 * code; any other failure is a bug and propagates.
 */
export async function readRangeOpenedRoot(
  root: OpenedRoot,
  path: string,
  range: LineRange,
  options: SafeReadOptions,
): Promise<OpenedRootRangeResult> {
  const start = range.start;
  const end = range.end;
  const resourceScope = root.resourceScope();
  const none = (projection: OpenedRootRangeResult["projection"], reason: string): OpenedRootRangeResult => ({
    source: "current-snapshot", resourceScope, path, projection, reason, content: "", startLine: null, endLine: null,
    truncated: false, clipped: false, basis: null, stable: false,
  });
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    return none("refused", "INVALID_RANGE");
  }
  let first: ObservedFile;
  try {
    first = await observeFile(root, path);
  } catch (error) {
    if (!(error instanceof OpenedResourceRefusal)) throw error;
    return none(error.code === "NOT_FOUND" ? "error" : "refused", error.code);
  }
  const actual = observedActual(first);
  const policy = evaluatePolicy(
    { path: options.policyPath ?? path, lines: actual.lines, bytes: actual.bytes },
    { graftignorePatterns: options.graftignorePatterns },
  );
  if (policy instanceof RefusedResult) return none("refused", policy.reason);
  if (first.utf8 === null) return none("refused", "INVALID_UTF8");
  if (start > actual.lines) return none("refused", "INVALID_RANGE");
  const cut = readRange(first, start, end);
  if (cut.content === undefined || cut.startLine === undefined || cut.endLine === undefined) {
    return none("refused", cut.reason ?? "INVALID_RANGE");
  }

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
    projection: "range",
    reason: cut.reason ?? policy.reason,
    content: cut.content,
    startLine: cut.startLine,
    endLine: cut.endLine,
    truncated: cut.truncated === true,
    clipped: cut.clipped === true,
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
const isLine = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** Strict guard for a range result: no unknown or inherited fields, string ids, closed nested shapes. */
export function isOpenedRootRangeResult(value: unknown): value is OpenedRootRangeResult {
  if (!exactly(value, [
    "source", "resourceScope", "path", "projection", "reason", "content", "startLine", "endLine",
    "truncated", "clipped", "basis", "stable",
  ])) return false;
  const scope = value["resourceScope"];
  const basis = value["basis"];
  const projection = value["projection"];
  const delivered = projection === "range";
  return value["source"] === "current-snapshot"
    && exactly(scope, ["kind", "rootId"]) && scope["kind"] === "opened-root" && isString(scope["rootId"])
    && isString(value["path"])
    && (projection === "range" || projection === "refused" || projection === "error" || projection === "unstable")
    && isString(value["reason"])
    && isString(value["content"])
    && typeof value["truncated"] === "boolean" && typeof value["clipped"] === "boolean"
    && value["stable"] === delivered
    && (delivered
      ? isLine(value["startLine"]) && isLine(value["endLine"]) && value["endLine"] >= value["startLine"]
        && exactly(basis, ["digest", "bytes"]) && isString(basis["digest"])
        && typeof basis["bytes"] === "number" && Number.isSafeInteger(basis["bytes"])
      : value["startLine"] === null && value["endLine"] === null && basis === null && value["content"] === ""
        && value["truncated"] === false && value["clipped"] === false);
}
