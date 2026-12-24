// G6.4 managed provider-store initialization.
// See docs/design/SURFACE_g6-4-provider-store-init.md.

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import type { HistoryProvider } from "./history-binding.js";
import { RecordGenerationConflictError, createRecordStore } from "./record-store.js";

export interface ProviderStoreRef {
  readonly workspaceId: string;
  readonly historyBindingId: string;
}
export interface ProviderStoreInput extends ProviderStoreRef {
  readonly historyStoreId: string;
  readonly provider: HistoryProvider;
}
export interface ProviderStoreInitResult {
  readonly status: "initialized" | "already-initialized";
}
export type ProviderStoreValidation =
  | { readonly status: "absent" | "uninitialized" | "valid" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export class ProviderStoreMismatchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProviderStoreMismatchError";
  }
}

export interface ProviderStoreService {
  initialize(input: ProviderStoreInput): Promise<ProviderStoreInitResult>;
  validate(ref: ProviderStoreRef): Promise<ProviderStoreValidation>;
}

const PRIVATE_DIR_MODE = 0o700;
const PROVIDER_PAIRS: Readonly<Record<HistoryProvider["kind"], HistoryProvider["adapter"]>> = {
  "echo-native": "echo",
  "git-warp-imported": "git-warp-import",
  "fallback-translated": "git-warp-fallback",
};

interface Manifest {
  readonly schemaVersion: 1;
  readonly historyStoreId: string;
  readonly historyBindingId: string;
  readonly workspaceId: string;
  readonly provider: HistoryProvider;
  readonly state: "initialized";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function hasOnly(v: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(v).every((k) => keys.includes(k));
}
function isTyped(v: unknown, kind: IdKind): v is string {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
}
function isProvider(v: unknown): v is HistoryProvider {
  return isObject(v) && hasOnly(v, ["kind", "adapter"])
    && typeof v["kind"] === "string" && Object.hasOwn(PROVIDER_PAIRS, v["kind"])
    && PROVIDER_PAIRS[v["kind"] as HistoryProvider["kind"]] === v["adapter"];
}
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function assertRef(ref: ProviderStoreRef): void {
  if (!isTyped(ref.workspaceId, "workspace")) throw new Error("Invalid workspaceId");
  if (!isTyped(ref.historyBindingId, "historyBinding")) throw new Error("Invalid historyBindingId");
}
function assertInput(input: ProviderStoreInput): void {
  assertRef(input);
  if (!isTyped(input.historyStoreId, "historyStore")) throw new Error("Invalid historyStoreId");
  if (!isProvider(input.provider)) throw new Error("Invalid provider");
}

function manifestOf(input: ProviderStoreInput): Manifest {
  return {
    schemaVersion: 1,
    historyStoreId: input.historyStoreId,
    historyBindingId: input.historyBindingId,
    workspaceId: input.workspaceId,
    provider: { kind: input.provider.kind, adapter: input.provider.adapter },
    state: "initialized",
  };
}

/** Accepts exactly the manifests this store reads for the binding. */
export function manifestGuard(ref: ProviderStoreRef): (v: unknown) => v is Manifest {
  return (v): v is Manifest => isObject(v)
    && hasOnly(v, ["schemaVersion", "historyStoreId", "historyBindingId", "workspaceId", "provider", "state"])
    && v["schemaVersion"] === 1 && v["state"] === "initialized"
    && isTyped(v["historyStoreId"], "historyStore")
    && v["historyBindingId"] === ref.historyBindingId && v["workspaceId"] === ref.workspaceId
    && isProvider(v["provider"]);
}

function sameIdentity(a: Manifest, b: Manifest): boolean {
  return a.historyStoreId === b.historyStoreId && a.provider.kind === b.provider.kind
    && a.provider.adapter === b.provider.adapter;
}

function assertOwned(uid: number, target: string): void {
  const me = process.getuid?.();
  if (me !== undefined && uid !== me) throw new Error(`Refusing provider storage not owned by the current user: ${target}`);
}

/** Create `dir` privately, or verify an existing one is a real, owned directory. */
async function ensurePrivateDir(dir: string): Promise<void> {
  try {
    await fsp.mkdir(dir, { mode: PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const stat = await fsp.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Refusing unsafe provider storage directory: ${dir}`);
  assertOwned(stat.uid, dir);
  if (process.platform !== "win32") await fsp.chmod(dir, PRIVATE_DIR_MODE);
}

export function createProviderStoreService(options: { readonly root: string }): ProviderStoreService {
  const root = path.resolve(options.root);
  const records = createRecordStore({ root });
  const segments = (ref: ProviderStoreRef): readonly string[] =>
    ["workspaces", ref.workspaceId, "history", ref.historyBindingId];
  const manifestPath = (ref: ProviderStoreRef): string => [...segments(ref), "store.json"].join("/");

  /** Walk the store path without creating anything; report the first problem. */
  async function inspect(ref: ProviderStoreRef): Promise<"missing" | "ok" | { readonly problem: string }> {
    let current = root;
    for (const part of [...segments(ref), "provider"]) {
      let stat;
      try {
        stat = await fsp.lstat(current);
      } catch (error: unknown) {
        if (hasCode(error, "ENOENT")) return "missing";
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { problem: `unsafe directory ${path.relative(root, current) || "."}` };
      current = path.join(current, part);
    }
    let leaf;
    try {
      leaf = await fsp.lstat(current);
    } catch (error: unknown) {
      if (hasCode(error, "ENOENT")) return "missing";
      throw error;
    }
    if (leaf.isSymbolicLink() || !leaf.isDirectory()) return { problem: "provider directory is not a real directory" };
    const me = process.getuid?.();
    if (me !== undefined && leaf.uid !== me) return { problem: "provider directory is not owned by the current user" };
    if (process.platform !== "win32" && (leaf.mode & 0o077) !== 0) return { problem: "provider directory is not private" };
    return "ok";
  }

  return {
    async initialize(input) {
      assertInput(input);
      const wanted = manifestOf(input);
      let current = root;
      await ensurePrivateDir(current);
      for (const part of [...segments(input), "provider"]) {
        current = path.join(current, part);
        await ensurePrivateDir(current);
      }
      const rel = manifestPath(input);
      const guard = manifestGuard(input);
      const settle = (found: Manifest): ProviderStoreInitResult => {
        if (!sameIdentity(found, wanted)) {
          throw new ProviderStoreMismatchError(
            `Provider store for binding ${input.historyBindingId} already belongs to store ${found.historyStoreId}`);
        }
        return { status: "already-initialized" };
      };
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const existing = await records.read(rel, guard, { failClosedOnQuarantine: true });
        if (existing.status === "quarantined") throw new Error(`Provider store manifest is quarantined: ${existing.reason}`);
        if (existing.status === "ok") return settle(existing.data);
        try {
          await records.write(rel, wanted, { expectedGeneration: 0, failClosedOnQuarantine: true });
          return { status: "initialized" };
        } catch (error: unknown) {
          if (!(error instanceof RecordGenerationConflictError)) throw error;
        }
      }
      throw new Error("Provider store initialization is too contended");
    },

    async validate(ref) {
      assertRef(ref);
      const seen = await inspect(ref);
      if (typeof seen === "object") return { status: "invalid", reason: seen.problem };
      const manifest = await records.read(manifestPath(ref), manifestGuard(ref), { failClosedOnQuarantine: true });
      if (manifest.status === "quarantined") return manifest;
      if (manifest.status === "absent") {
        return seen === "ok" || (await fsp.stat(path.join(root, ...segments(ref))).then(() => true, () => false))
          ? { status: "uninitialized" } : { status: "absent" };
      }
      if (seen === "missing") return { status: "invalid", reason: "manifest exists but the provider directory is missing" };
      return { status: "valid" };
    },
  };
}
