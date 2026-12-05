// RED skeleton (G9.1): unvalidated reader.
import {
  withStableRepoLocalStore,
  type StableReadOptions,
} from "./hardened-git.js";

export class RepoLocalReadRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`Refusing repo-local history read: ${reason}`);
    this.name = "RepoLocalReadRefusedError";
  }
}

export interface StoreRef { readonly name: string; readonly oid: string }
export interface StoreTreeEntry { readonly name: string; readonly mode: string; readonly type: string; readonly oid: string }
export interface StoreTreePath { readonly path: string; readonly mode: string; readonly type: string; readonly oid: string }
export type StoreObjectType = "blob" | "tree" | "commit" | "tag";

export function isSafeTreeEntryName(name: string): boolean {
  return name.length > 0;
}

export async function listStoreRefs(
  gitDir: string,
  options: StableReadOptions & { readonly maxRefs?: number } = {},
): Promise<readonly StoreRef[]> {
  return withStableRepoLocalStore(gitDir, async (run) => {
    const out = (await run(["for-each-ref", "--format=%(objectname) %(refname)"])).stdout;
    return out.split("\n").filter((l) => l.length > 0).map((l) => {
      const [oid = "", name = ""] = l.split(" ");
      return { name, oid };
    });
  }, options);
}

export async function readStoreObject(
  gitDir: string,
  oid: string,
  type: StoreObjectType,
  options: StableReadOptions & { readonly maxBytes?: number } = {},
): Promise<string> {
  return withStableRepoLocalStore(gitDir, async (run) => (await run(["cat-file", type, oid])).stdout, options);
}

export async function readStoreTree(
  gitDir: string,
  oid: string,
  options: StableReadOptions & { readonly maxEntries?: number } = {},
): Promise<readonly StoreTreeEntry[]> {
  return withStableRepoLocalStore(gitDir, async (run) => {
    const out = (await run(["ls-tree", "-z", oid])).stdout;
    return out.split("\0").filter((l) => l.length > 0).map((l) => {
      const tab = l.indexOf("\t");
      const [mode = "", t = "", o = ""] = l.slice(0, tab).split(" ");
      return { name: l.slice(tab + 1), mode, type: t, oid: o };
    });
  }, options);
}

export async function walkStoreTree(
  gitDir: string,
  oid: string,
  options: StableReadOptions & { readonly maxDepth?: number; readonly maxEntries?: number } = {},
): Promise<readonly StoreTreePath[]> {
  const out: StoreTreePath[] = [];
  const visit = async (tree: string, prefix: string): Promise<void> => {
    for (const e of await readStoreTree(gitDir, tree, options)) {
      const p = prefix === "" ? e.name : `${prefix}/${e.name}`;
      out.push({ path: p, mode: e.mode, type: e.type, oid: e.oid });
      if (e.type === "tree") await visit(e.oid, p);
    }
  };
  await visit(oid, "");
  return out;
}
