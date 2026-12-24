// G9.5 repo-local initialize and bind. See docs/design/SURFACE_g9-5-initialize-and-bind.md.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { verifyPlanTargets, type OperationPlan } from "../contracts/operation-plan.js";
import type { ResourceCapabilityStore } from "../daemon/resource-capabilities.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import type { HistoryProvider } from "./history-binding.js";
import { createMutationJournal, type ExecuteResult, type ProbeOutcome } from "./mutation-journal.js";
import { RecordGenerationConflictError, createRecordStore, type RecordReadResult } from "./record-store.js";
import { authorizeRepoLocalTrackPlan } from "./track-plan.js";

export interface RepoLocalBindingInput {
  readonly workspaceId: string;
  readonly historyBindingId: string;
  readonly historyStoreId: string;
  readonly provider: HistoryProvider;
}

export interface RepoLocalInitInput {
  readonly credential: string;
  readonly idempotencyKey: string;
  readonly plan: OperationPlan;
  /** Absolute path of the target repository's root. */
  readonly repoRoot: string;
  readonly binding: RepoLocalBindingInput;
}

/** Test seams: each runs at one step of the commit and may hold it open. */
export interface RepoLocalInitHooks {
  /** After the manifest was found absent and before it is published. */
  readonly beforeManifestPublish?: (() => void | Promise<void>) | undefined;
  /** After the manifest and provider directory exist, before the binding record. */
  readonly afterManifest?: (() => void | Promise<void>) | undefined;
  /** After the binding record was written, before the journal commit. */
  readonly afterBinding?: (() => void | Promise<void>) | undefined;
}

export type RepoLocalInitRefusal =
  | "INVALID_INPUT" | "NOT_REPO_LOCAL" | "PLAN_MISMATCH" | "NOT_AUTHORIZED" | "BINDING_QUARANTINED";

export type RepoLocalInitResult =
  | ExecuteResult
  | { readonly status: "refused"; readonly reason: RepoLocalInitRefusal; readonly detail?: string };

export interface RepoLocalManifest {
  readonly schemaVersion: 1;
  readonly kind: "graft-repo-local-history";
  readonly historyStoreId: string;
  readonly provider: HistoryProvider;
  readonly providerDir: string;
}

export type RepoLocalManifestRead =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly manifest: RepoLocalManifest }
  | { readonly status: "invalid"; readonly reason: string };

export interface RepoLocalBindingRecord {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly historyBindingId: string;
  readonly historyStoreId: string;
  readonly storage: "repo-local";
  readonly provider: HistoryProvider;
}

export interface RepoLocalBindingKey {
  readonly workspaceId: string;
  readonly historyBindingId: string;
}

export interface RepoLocalInitService {
  initialize(input: RepoLocalInitInput): Promise<RepoLocalInitResult>;
  reconcile(): ReturnType<ReturnType<typeof createMutationJournal>["reconcile"]>;
  readBinding(key: RepoLocalBindingKey): Promise<RecordReadResult<RepoLocalBindingRecord>>;
  /** The manifest is an untrusted claim; this only parses it. */
  readManifest(repoRoot: string): Promise<RepoLocalManifestRead>;
}

const MANIFEST_KIND = "graft-repo-local-history";
const MANIFEST_MAX_BYTES = 64 * 1024;
const MANIFEST_KEYS = ["schemaVersion", "kind", "historyStoreId", "provider", "providerDir"];
const BINDING_KEYS = ["schemaVersion", "workspaceId", "historyBindingId", "historyStoreId", "storage", "provider"];
const INPUT_KEYS = ["workspaceId", "historyBindingId", "historyStoreId", "provider"];
const PROVIDER_PAIRS: Readonly<Record<string, string>> = {
  "echo-native": "echo",
  "git-warp-imported": "git-warp-import",
  "fallback-translated": "git-warp-fallback",
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function hasExactKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(v).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((k, i) => k === want[i]);
}
function isTyped(v: unknown, kind: IdKind): v is string {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
}
function isProvider(v: unknown): v is HistoryProvider {
  return isObject(v) && hasExactKeys(v, ["kind", "adapter"]) && typeof v["kind"] === "string"
    && Object.hasOwn(PROVIDER_PAIRS, v["kind"]) && PROVIDER_PAIRS[v["kind"]] === v["adapter"];
}
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
function isBindingInput(v: unknown): v is RepoLocalBindingInput {
  return isObject(v) && hasExactKeys(v, INPUT_KEYS) && isTyped(v["workspaceId"], "workspace")
    && isTyped(v["historyBindingId"], "historyBinding") && isTyped(v["historyStoreId"], "historyStore")
    && isProvider(v["provider"]);
}

export const repoLocalProviderDirOf = (historyBindingId: string): string => `history/${historyBindingId}/provider`;
export const repoLocalBindingPath = (k: RepoLocalBindingKey): string => `workspaces/${k.workspaceId}/history/${k.historyBindingId}/binding.json`;
export const repoLocalBindFenceResource = (k: RepoLocalBindingKey): string =>
  `repo-local-bind/${k.workspaceId}/${k.historyBindingId}`;

function isManifest(v: unknown): v is RepoLocalManifest {
  if (!isObject(v) || !hasExactKeys(v, MANIFEST_KEYS)) return false;
  if (v["schemaVersion"] !== 1 || v["kind"] !== MANIFEST_KIND || !isTyped(v["historyStoreId"], "historyStore")) return false;
  if (!isProvider(v["provider"]) || typeof v["providerDir"] !== "string") return false;
  const parts = v["providerDir"].split("/");
  return parts.length === 3 && parts[0] === "history" && isTyped(parts[1], "historyBinding") && parts[2] === "provider";
}
export function repoLocalBindingGuard(key: RepoLocalBindingKey): (v: unknown) => v is RepoLocalBindingRecord {
  return (v): v is RepoLocalBindingRecord => isObject(v) && hasExactKeys(v, BINDING_KEYS)
    && v["schemaVersion"] === 1 && v["storage"] === "repo-local"
    && v["workspaceId"] === key.workspaceId && v["historyBindingId"] === key.historyBindingId
    && isTyped(v["historyStoreId"], "historyStore") && isProvider(v["provider"]);
}

function parseFence(resource: string): RepoLocalBindingKey {
  const [prefix, workspaceId, historyBindingId, ...rest] = resource.split("/");
  if (prefix !== "repo-local-bind" || rest.length > 0 || !isTyped(workspaceId, "workspace") || !isTyped(historyBindingId, "historyBinding")) {
    throw new Error("Malformed repo-local bind fence resource");
  }
  return { workspaceId, historyBindingId };
}

function conflict(code: string, detail: string): Error {
  return new Error(`${code}: ${detail}`);
}

function assertOwned(uid: number, target: string): void {
  const me = process.getuid?.();
  if (me !== undefined && uid !== me) throw conflict("UNSAFE_TARGET", `not owned by the current user: ${target}`);
}

/** Create `dir` (default mode, the repo is shared), or verify it is a real, owned directory. */
async function ensureRealDir(dir: string): Promise<void> {
  try {
    await fsp.mkdir(dir);
  } catch (error: unknown) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const stat = await fsp.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw conflict("UNSAFE_TARGET", `not a real directory: ${path.basename(dir)}`);
  assertOwned(stat.uid, dir);
}

export async function readRepoLocalManifestFile(repoRoot: string): Promise<RepoLocalManifestRead> {
  const graftDir = path.join(repoRoot, ".graft");
  try {
    const dir = await fsp.lstat(graftDir);
    if (dir.isSymbolicLink() || !dir.isDirectory()) return { status: "invalid", reason: ".graft is not a real directory" };
  } catch (error: unknown) {
    if (hasCode(error, "ENOENT")) return { status: "absent" };
    throw error;
  }
  let handle;
  try {
    handle = await fsp.open(path.join(graftDir, "manifest.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error: unknown) {
    if (hasCode(error, "ENOENT")) return { status: "absent" };
    if (hasCode(error, "ELOOP")) return { status: "invalid", reason: "manifest is a symlink" };
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MANIFEST_MAX_BYTES) return { status: "invalid", reason: "manifest is not a bounded regular file" };
    const text = await handle.readFile({ encoding: "utf8" });
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return { status: "invalid", reason: "manifest is not JSON" }; }
    return isManifest(parsed) ? { status: "ok", manifest: parsed } : { status: "invalid", reason: "manifest does not match the schema" };
  } finally {
    await handle.close();
  }
}

function sameManifest(found: RepoLocalManifest, wanted: RepoLocalManifest): boolean {
  return found.historyStoreId === wanted.historyStoreId && found.providerDir === wanted.providerDir
    && found.provider.kind === wanted.provider.kind && found.provider.adapter === wanted.provider.adapter;
}

export function createRepoLocalInitService(options: {
  readonly root: string;
  readonly now: () => Date;
  readonly capabilities: ResourceCapabilityStore;
  readonly hooks?: RepoLocalInitHooks | undefined;
}): RepoLocalInitService {
  const { now, capabilities, hooks } = options;
  const store = createRecordStore({ root: options.root });

  const readBinding = (key: RepoLocalBindingKey) =>
    store.read(repoLocalBindingPath(key), repoLocalBindingGuard(key), { failClosedOnQuarantine: true });

  async function fenceGeneration(key: RepoLocalBindingKey): Promise<number> {
    const read = await readBinding(key);
    if (read.status === "quarantined") throw new Error(`Repo-local binding is quarantined: ${read.reason}`);
    return read.status === "ok" ? read.generation : 0;
  }

  const journal = createMutationJournal({ store, now, fenceReader: (r) => fenceGeneration(parseFence(r)) });

  /** Create or confirm the manifest and provider directory; never adopt a different manifest. */
  async function ensureTarget(repoRoot: string, wanted: RepoLocalManifest, historyBindingId: string): Promise<void> {
    const confirm = (read: RepoLocalManifestRead): boolean => {
      if (read.status === "invalid") throw conflict("MANIFEST_INVALID", read.reason);
      if (read.status === "ok") {
        if (!sameManifest(read.manifest, wanted)) throw conflict("MANIFEST_CONFLICT", "the repository already holds a different history store");
        return true;
      }
      return false;
    };
    const present = confirm(await readRepoLocalManifestFile(repoRoot));
    const graftDir = path.join(repoRoot, ".graft");
    for (const dir of [graftDir, path.join(graftDir, "history"), path.join(graftDir, "history", historyBindingId),
      path.join(graftDir, ...repoLocalProviderDirOf(historyBindingId).split("/"))]) {
      await ensureRealDir(dir);
    }
    if (present) return;
    await hooks?.beforeManifestPublish?.();
    const temp = path.join(graftDir, `.manifest.${crypto.randomUUID()}.tmp`);
    try {
      const handle = await fsp.open(temp, "wx", 0o644);
      try {
        await handle.writeFile(`${JSON.stringify(wanted, null, 2)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await fsp.link(temp, path.join(graftDir, "manifest.json"));
      } catch (error: unknown) {
        if (!hasCode(error, "EEXIST")) throw error;
        confirm(await readRepoLocalManifestFile(repoRoot));
      }
    } finally {
      await fsp.rm(temp, { force: true });
    }
  }

  async function writeBinding(record: RepoLocalBindingRecord): Promise<void> {
    try {
      await store.write(repoLocalBindingPath(record), record, { expectedGeneration: 0, failClosedOnQuarantine: true });
    } catch (error: unknown) {
      if (!(error instanceof RecordGenerationConflictError)) throw error;
      const existing = await readBinding(record);
      if (existing.status !== "ok" || existing.data.historyStoreId !== record.historyStoreId
        || existing.data.provider.kind !== record.provider.kind) {
        throw conflict("BINDING_CONFLICT", "a different binding already exists for this key");
      }
    }
  }

  async function validateInput(input: RepoLocalInitInput): Promise<RepoLocalInitResult | undefined> {
    const refuse = (reason: RepoLocalInitRefusal, detail?: string): RepoLocalInitResult =>
      ({ status: "refused", reason, ...(detail === undefined ? {} : { detail }) });
    if (!isObject(input) || typeof input.credential !== "string" || typeof input.idempotencyKey !== "string"
      || input.idempotencyKey === "" || !isBindingInput(input.binding) || typeof input.repoRoot !== "string"
      || !path.isAbsolute(input.repoRoot)) return refuse("INVALID_INPUT");
    try {
      const stat = await fsp.lstat(input.repoRoot);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return refuse("INVALID_INPUT", "repoRoot is not a real directory");
    } catch (error: unknown) {
      if (hasCode(error, "ENOENT")) return refuse("INVALID_INPUT", "repoRoot does not exist");
      throw error;
    }
    const { plan, binding } = input;
    const repoLocal = isObject(plan) && plan.operation === "track" && isObject(plan.preconditions)
      && plan.preconditions["historyStorage"] === "repo-local" && isObject(plan.effects) && plan.effects.targetRepoMutation;
    if (!repoLocal) return refuse("NOT_REPO_LOCAL");
    const provider = `.graft/history/${binding.historyBindingId}/provider`;
    const expectedWrites = [provider, ".graft/manifest.json", `workspaces/${binding.workspaceId}/history/${binding.historyBindingId}/binding`].sort();
    const declared: unknown = plan.effects.writeTargets;
    const writes = Array.isArray(declared) ? declared.filter((w): w is string => typeof w === "string").sort() : [];
    if (plan.workspaceId !== binding.workspaceId || plan.preconditions["historyBindingId"] !== binding.historyBindingId
      || writes.length !== expectedWrites.length || writes.some((w, i) => w !== expectedWrites[i])
      || !verifyPlanTargets(plan, [...expectedWrites, binding.historyBindingId]).ok) return refuse("PLAN_MISMATCH");
    const decision = authorizeRepoLocalTrackPlan(capabilities, input.credential, plan);
    if (!decision.ok) return refuse(decision.reason === "not-repo-local" ? "NOT_REPO_LOCAL" : "NOT_AUTHORIZED");
    const existing = await readBinding(binding);
    if (existing.status === "quarantined") return refuse("BINDING_QUARANTINED");
    return undefined;
  }

  async function initialize(input: RepoLocalInitInput): Promise<RepoLocalInitResult> {
    const refused = await validateInput(input);
    if (refused !== undefined) return refused;
    const b = input.binding;
    const manifest: RepoLocalManifest = {
      schemaVersion: 1, kind: MANIFEST_KIND, historyStoreId: b.historyStoreId,
      provider: { kind: b.provider.kind, adapter: b.provider.adapter }, providerDir: repoLocalProviderDirOf(b.historyBindingId),
    };
    const record: RepoLocalBindingRecord = {
      schemaVersion: 1, workspaceId: b.workspaceId, historyBindingId: b.historyBindingId,
      historyStoreId: b.historyStoreId, storage: "repo-local", provider: manifest.provider,
    };
    return journal.execute({
      idempotencyKey: input.idempotencyKey,
      plan: input.plan,
      fence: { resource: repoLocalBindFenceResource(b), generation: await fenceGeneration(b) },
      subject: JSON.parse(JSON.stringify({ ...record, schemaVersion: undefined })) as unknown,
      apply: async () => {
        await ensureTarget(input.repoRoot, manifest, b.historyBindingId);
        await hooks?.afterManifest?.();
        await writeBinding(record);
        await hooks?.afterBinding?.();
        return { workspaceId: b.workspaceId, historyBindingId: b.historyBindingId, historyStoreId: b.historyStoreId };
      },
    });
  }

  async function probe(record: { readonly fence: { readonly resource: string }; readonly subject?: unknown }): Promise<ProbeOutcome> {
    const key = parseFence(record.fence.resource);
    const read = await readBinding(key);
    if (read.status === "quarantined" || !isObject(record.subject)) return { outcome: "indeterminate" };
    if (read.status === "absent") return { outcome: "not-applied" };
    const { schemaVersion: _version, ...stored } = read.data;
    if (JSON.stringify(stored) !== JSON.stringify(record.subject)) return { outcome: "not-applied" };
    return { outcome: "applied", result: { ...key, historyStoreId: read.data.historyStoreId } };
  }

  return {
    initialize,
    reconcile: () => journal.reconcile(probe, { owns: (resource) => resource.startsWith("repo-local-bind/") }),
    readBinding,
    async readManifest(repoRoot) {
      if (typeof repoRoot !== "string" || !path.isAbsolute(repoRoot)) return { status: "invalid", reason: "repoRoot must be absolute" };
      return readRepoLocalManifestFile(repoRoot);
    },
  };
}
