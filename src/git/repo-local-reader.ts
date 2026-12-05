// ---------------------------------------------------------------------------
// Hardened repo-local reader (G9.1)
// ---------------------------------------------------------------------------
//
// Reads a repo-local history store as hostile input. Every read runs inside
// `withStableRepoLocalStore`, so the store passes the preflight (G9.2 policy
// plus the whole-store walk) and must look the same after the read. On top of
// that, this module validates what Git reports: ref names and counts, object
// IDs, types and sizes, tree entry names and modes, and tree walk bounds.

import {
  withStableRepoLocalStore,
  type RepoLocalStoreRunner,
  type StableReadOptions,
} from "./hardened-git.js";

/** Why a read was refused; stable for callers and tests, unlike the message. */
export type RepoLocalReadRefusal =
  | "invalid-object-id"
  | "unreadable"
  | "wrong-type"
  | "too-large"
  | "output-exceeded"
  | "too-many-refs"
  | "invalid-ref"
  | "too-many-entries"
  | "too-deep"
  | "invalid-tree-entry"
  | "unsafe-name";

export class RepoLocalReadRefusedError extends Error {
  constructor(readonly code: RepoLocalReadRefusal, readonly reason: string) {
    super(`Refusing repo-local history read: ${reason}`);
    this.name = "RepoLocalReadRefusedError";
  }
}

export type StoreObjectType = "blob" | "tree" | "commit" | "tag";

export interface StoreRef {
  readonly name: string;
  readonly oid: string;
}

export interface StoreTreeEntry {
  readonly name: string;
  readonly mode: string;
  readonly type: "blob" | "tree" | "commit";
  readonly oid: string;
}

export interface StoreTreePath {
  readonly path: string;
  readonly mode: string;
  readonly type: "blob" | "tree" | "commit";
  readonly oid: string;
}

export interface StoreReadOptions extends StableReadOptions {
  /** Kill each Git command after this many milliseconds. Defaults to the runner's 60 seconds. */
  readonly timeoutMs?: number;
}

const DEFAULT_MAX_REFS = 10_000;
const DEFAULT_MAX_OBJECT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TREE_DEPTH = 64;
const DEFAULT_MAX_TREE_ENTRIES = 100_000;
/** Upper bound on one `ls-tree -z` line: mode, type, a SHA-256 ID and a long name. */
const MAX_TREE_LINE_BYTES = 4_200;

/** A full SHA-1 or SHA-256 object ID in lowercase hexadecimal; nothing Git would parse as a revision or option. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Tree entry modes Git writes, with the object type each one names. */
const TREE_ENTRY_MODES: ReadonlyMap<string, StoreTreeEntry["type"]> = new Map([
  ["100644", "blob"],
  ["100755", "blob"],
  ["120000", "blob"],
  ["040000", "tree"],
  ["160000", "commit"],
]);

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Characters HFS+ ignores when comparing names, which can disguise `.git`. */
const IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/**
 * A tree entry name is safe when it is exactly one path component that cannot
 * escape the directory it is joined to and cannot name `.git`: not empty, not
 * `.` or `..`, no `/`, `\` or control character, and not `.git` (or `git~1`)
 * in any case, after removing characters HFS+ ignores and the trailing dots
 * and spaces NTFS drops, and after cutting an NTFS stream suffix at the first `:`.
 */
export function isSafeTreeEntryName(name: string): boolean {
  if (name.length === 0 || name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || hasControlCharacter(name)) return false;
  // NTFS reads `name:stream` as a stream of `name`, so `.git::$INDEX_ALLOCATION` is `.git`.
  const colon = name.indexOf(":");
  const base = colon < 0 ? name : name.slice(0, colon);
  const folded = base.replace(IGNORABLE, "").replace(/[. ]+$/u, "").toLowerCase();
  return folded !== ".git" && folded !== "git~1";
}

function isSafeRefName(name: string): boolean {
  return name.startsWith("refs/") && !name.includes("..") && !name.includes(" ")
    && !name.includes("\\") && !hasControlCharacter(name);
}

function requireObjectId(oid: string): void {
  if (!OBJECT_ID.test(oid)) throw new RepoLocalReadRefusedError("invalid-object-id", "the object ID is not a full hexadecimal object ID");
}

function runOptions(options: StoreReadOptions, extra: { input?: string; maxBufferBytes?: number } = {}): {
  input?: string; maxBufferBytes?: number; timeoutMs?: number;
} {
  return { ...extra, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) };
}

/** Type and inflated size from the object header, before any content is read. */
async function objectHeader(
  run: RepoLocalStoreRunner,
  oid: string,
  options: StoreReadOptions,
): Promise<{ type: string; size: number }> {
  const result = await run(["cat-file", "--batch-check"], runOptions(options, { input: `${oid}\n` }));
  const fields = result.stdout.trim().split(" ");
  if (result.status !== 0 || fields.length !== 3 || fields[0] !== oid) {
    throw new RepoLocalReadRefusedError("unreadable", "the object is missing or unreadable");
  }
  const size = Number(fields[2]);
  if (!Number.isSafeInteger(size) || size < 0) throw new RepoLocalReadRefusedError("unreadable", "the object size is invalid");
  return { type: fields[1] ?? "", size };
}

/** List refs: at most `maxRefs` (default 10 000), each under `refs/` with a full object ID. */
export async function listStoreRefs(
  gitDir: string,
  options: StoreReadOptions & { readonly maxRefs?: number },
): Promise<readonly StoreRef[]> {
  const maxRefs = options.maxRefs ?? DEFAULT_MAX_REFS;
  return withStableRepoLocalStore(gitDir, async (run) => {
    const result = await run(
      ["for-each-ref", `--count=${String(maxRefs + 1)}`, "--format=%(objectname) %(refname)"],
      runOptions(options, { maxBufferBytes: (maxRefs + 1) * MAX_TREE_LINE_BYTES }),
    );
    if (result.status !== 0) throw new RepoLocalReadRefusedError("unreadable", "listing refs failed");
    const lines = result.stdout.split("\n").filter((line) => line.length > 0);
    if (lines.length > maxRefs) throw new RepoLocalReadRefusedError("too-many-refs", `the store has more than ${String(maxRefs)} refs`);
    return lines.map((line) => {
      const space = line.indexOf(" ");
      const oid = line.slice(0, space);
      const name = line.slice(space + 1);
      if (space < 0 || !OBJECT_ID.test(oid) || !isSafeRefName(name)) {
        throw new RepoLocalReadRefusedError("invalid-ref", "a ref has an invalid name or value");
      }
      return { name, oid };
    });
  }, options);
}

/**
 * Read one object's content as text. The ID must be a full object ID, the
 * type must match, and the size from the header must be within `maxBytes`
 * (default 16 MiB) before the content is inflated; the read is bounded too.
 */
export async function readStoreObject(
  gitDir: string,
  oid: string,
  type: StoreObjectType,
  options: StoreReadOptions & { readonly maxBytes?: number },
): Promise<string> {
  requireObjectId(oid);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_OBJECT_BYTES;
  return withStableRepoLocalStore(gitDir, async (run) => {
    const header = await objectHeader(run, oid, options);
    if (header.type !== type) throw new RepoLocalReadRefusedError("wrong-type", `the object is a ${header.type}, not a ${type}`);
    if (header.size > maxBytes) throw new RepoLocalReadRefusedError("too-large", `the object is larger than ${String(maxBytes)} bytes`);
    const result = await run(["cat-file", type, oid], runOptions(options, { maxBufferBytes: maxBytes }));
    if (result.outputExceeded) throw new RepoLocalReadRefusedError("output-exceeded", `the object is larger than ${String(maxBytes)} bytes`);
    if (result.status !== 0) throw new RepoLocalReadRefusedError("unreadable", "the object is unreadable");
    return result.stdout;
  }, options);
}

async function readTreeWith(
  run: RepoLocalStoreRunner,
  oid: string,
  maxEntries: number,
  options: StoreReadOptions,
): Promise<readonly StoreTreeEntry[]> {
  requireObjectId(oid);
  const header = await objectHeader(run, oid, options);
  if (header.type !== "tree") throw new RepoLocalReadRefusedError("wrong-type", `the object is a ${header.type}, not a tree`);
  const result = await run(
    ["ls-tree", "-z", "--full-tree", oid],
    runOptions(options, { maxBufferBytes: (maxEntries + 1) * MAX_TREE_LINE_BYTES }),
  );
  if (result.outputExceeded) throw new RepoLocalReadRefusedError("output-exceeded", `the tree has more than ${String(maxEntries)} entries`);
  if (result.status !== 0) throw new RepoLocalReadRefusedError("unreadable", "the tree is unreadable");
  const records = result.stdout.split("\0").filter((record) => record.length > 0);
  if (records.length > maxEntries) {
    throw new RepoLocalReadRefusedError("too-many-entries", `the tree has more than ${String(maxEntries)} entries`);
  }
  return records.map((record) => {
    const tab = record.indexOf("\t");
    const [mode = "", entryType = "", entryOid = "", ...rest] = (tab < 0 ? "" : record.slice(0, tab)).split(" ");
    const name = record.slice(tab + 1);
    const expectedType = TREE_ENTRY_MODES.get(mode);
    if (tab < 0 || rest.length > 0 || expectedType === undefined || expectedType !== entryType || !OBJECT_ID.test(entryOid)) {
      throw new RepoLocalReadRefusedError("invalid-tree-entry", "a tree entry has an invalid mode, type or object ID");
    }
    if (!isSafeTreeEntryName(name)) throw new RepoLocalReadRefusedError("unsafe-name", "a tree entry has an unsafe name");
    return { name, mode, type: expectedType, oid: entryOid };
  });
}

/** Read one tree: at most `maxEntries` (default 100 000), each with a safe name and a mode Git writes. */
export async function readStoreTree(
  gitDir: string,
  oid: string,
  options: StoreReadOptions & { readonly maxEntries?: number },
): Promise<readonly StoreTreeEntry[]> {
  requireObjectId(oid);
  return withStableRepoLocalStore(
    gitDir,
    (run) => readTreeWith(run, oid, options.maxEntries ?? DEFAULT_MAX_TREE_ENTRIES, options),
    options,
  );
}

/**
 * Walk a tree depth-first in one stable read, returning every entry with its
 * slash-joined path. Refuses past `maxDepth` path components (default 64) or
 * `maxEntries` entries in total (default 100 000); the total counts repeated
 * subtrees each time, so a small DAG cannot expand without bound.
 */
export async function walkStoreTree(
  gitDir: string,
  rootOid: string,
  options: StoreReadOptions & { readonly maxDepth?: number; readonly maxEntries?: number },
): Promise<readonly StoreTreePath[]> {
  requireObjectId(rootOid);
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_TREE_DEPTH;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_TREE_ENTRIES;
  return withStableRepoLocalStore(gitDir, async (run) => {
    const paths: StoreTreePath[] = [];
    const visit = async (oid: string, prefix: string, depth: number): Promise<void> => {
      for (const entry of await readTreeWith(run, oid, maxEntries - paths.length, options)) {
        if (depth + 1 > maxDepth) throw new RepoLocalReadRefusedError("too-deep", `the tree is nested deeper than ${String(maxDepth)}`);
        if (paths.length >= maxEntries) throw new RepoLocalReadRefusedError("too-many-entries", `the tree has more than ${String(maxEntries)} entries`);
        const entryPath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        paths.push({ path: entryPath, mode: entry.mode, type: entry.type, oid: entry.oid });
        if (entry.type === "tree") await visit(entry.oid, entryPath, depth + 1);
      }
    };
    await visit(rootOid, "", 0);
    return paths;
  }, options);
}
