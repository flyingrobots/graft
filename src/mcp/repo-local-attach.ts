// G9.6 portable attachment validation. See docs/design/SURFACE_g9-6-portable-attachment-validation.md.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
  RepoLocalStoreChangedError,
  withStableRepoLocalStore,
  type StoreClock,
} from "../git/hardened-git.js";
import type { ResourceCapabilityStore } from "../daemon/resource-capabilities.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { isIncarnationRecord, type IncarnationRecord } from "./incarnation-records.js";
import {
  RecordGenerationConflictError,
  RecordQuarantinedError,
  createRecordStore,
  type RecordReadResult,
} from "./record-store.js";
import {
  readRepoLocalManifestFile,
  repoLocalBindingGuard,
  repoLocalBindingPath,
  type RepoLocalBindingKey,
  type RepoLocalBindingRecord,
} from "./repo-local-init.js";

export interface RepoLocalAttachInput {
  readonly credential: string;
  readonly workspaceId: string;
  readonly incarnationId: string;
  /** Absolute path of this checkout's root. */
  readonly repoRoot: string;
  /** The store ID the operator confirmed out of band; the manifest's ID is only a claim. */
  readonly expectedHistoryStoreId: string;
}

/** Test seams: each runs at one step and may hold it open or change the world. */
export interface RepoLocalAttachHooks {
  /** After the manifest was read and before the claimed binding is authorized. */
  readonly afterClaims?: (() => void | Promise<void>) | undefined;
  /** After a refusal was decided and before authorization is re-checked for it. */
  readonly beforeRefusal?: (() => void | Promise<void>) | undefined;
  /** After validation passed and before the final re-check and write. */
  readonly beforeWrite?: (() => void | Promise<void>) | undefined;
  /** After the binding record was written, before the final re-check. */
  readonly afterWrite?: (() => void | Promise<void>) | undefined;
}

export type RepoLocalAttachRefusal =
  | "INVALID_INPUT" | "NOT_AUTHORIZED" | "MANIFEST_ABSENT" | "MANIFEST_INVALID" | "STORE_ID_MISMATCH"
  | "INCARNATION_NOT_CONFIRMED" | "INCARNATION_ROOT_MISMATCH" | "INCARNATION_CHANGED"
  | "STORE_INVALID" | "STORE_CHANGED" | "BINDING_CONFLICT" | "BINDING_QUARANTINED";

export interface RepoLocalAttachment {
  readonly workspaceId: string;
  readonly historyBindingId: string;
  readonly historyStoreId: string;
  readonly incarnationId: string;
  /** SHA-256 over the provider store's relative paths, sizes and bytes. */
  readonly storeDigest: string;
}

export type RepoLocalAttachResult =
  | ({ readonly status: "attached" | "already-attached" } & RepoLocalAttachment)
  | { readonly status: "refused"; readonly reason: RepoLocalAttachRefusal };

export type RepoLocalValidateResult =
  | ({ readonly status: "valid" } & RepoLocalAttachment)
  | { readonly status: "refused"; readonly reason: RepoLocalAttachRefusal };

export interface RepoLocalAttachService {
  /** Validate the claim and, only if it holds, write the local binding record. */
  attach(input: RepoLocalAttachInput): Promise<RepoLocalAttachResult>;
  /** The same checks as `attach`, with no write and no quarantine. */
  validate(input: RepoLocalAttachInput): Promise<RepoLocalValidateResult>;
  readBinding(key: RepoLocalBindingKey): Promise<RecordReadResult<RepoLocalBindingRecord>>;
}

const INPUT_KEYS: readonly string[] = ["credential", "workspaceId", "incarnationId", "repoRoot", "expectedHistoryStoreId"];
const DEFAULT_MAX_STORE_BYTES = 256 * 1024 * 1024;
const READ_CHUNK = 64 * 1024;

interface Claims {
  readonly historyBindingId: string;
  readonly historyStoreId: string;
  readonly providerKind: string;
  readonly providerAdapter: string;
}
type Inspected =
  | { readonly ok: true; readonly claims: Claims; readonly digest: string }
  | { readonly ok: false; readonly reason: RepoLocalAttachRefusal };

class StoreTooLargeError extends Error {}

function isTyped(v: unknown, kind: IdKind): v is string {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
}

/** Copy the caller's object once, as null-prototype plain data, or refuse it. */
function snapshotInput(value: unknown): RepoLocalAttachInput | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== INPUT_KEYS.length || !keys.every((k) => typeof k === "string" && INPUT_KEYS.includes(k))) return undefined;
  const copy: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of INPUT_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor) || typeof descriptor.value !== "string") return undefined;
    Object.defineProperty(copy, key, { value: descriptor.value, enumerable: true, writable: false, configurable: false });
  }
  if (copy["credential"] === "" || !isTyped(copy["workspaceId"], "workspace") || !isTyped(copy["incarnationId"], "incarnation")
    || !isTyped(copy["expectedHistoryStoreId"], "historyStore") || !path.isAbsolute(copy["repoRoot"] ?? "")) return undefined;
  return copy as unknown as RepoLocalAttachInput;
}

function assertRealOwnedDir(stat: fs.Stats): void {
  const me = process.getuid?.();
  if (stat.isSymbolicLink() || !stat.isDirectory() || (me !== undefined && stat.uid !== me)) throw new Error("unsafe directory");
}

async function listSorted(dir: string, base: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = base === "" ? entry.name : `${base}/${entry.name}`;
    if (entry.isDirectory()) out.push(`${rel}/`, ...await listSorted(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

/** Hash relative paths, sizes and bytes of a store already shown to hold only plain files and directories. */
async function digestStore(dir: string, maxBytes: number): Promise<string> {
  const hash = crypto.createHash("sha256");
  let total = 0;
  for (const rel of await listSorted(dir, "")) {
    if (rel.endsWith("/")) { hash.update(`d\0${rel}\0`); continue; }
    const handle = await fsp.open(path.join(dir, ...rel.split("/")), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("not a regular file");
      total += stat.size;
      if (total > maxBytes) throw new StoreTooLargeError();
      hash.update(`f\0${rel}\0${String(stat.size)}\0`);
      const chunk = Buffer.alloc(READ_CHUNK);
      let read = 0;
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, READ_CHUNK, null);
        if (bytesRead === 0) break;
        read += bytesRead;
        if (read > stat.size) throw new Error("file grew during the read");
        hash.update(chunk.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
  }
  return hash.digest("hex");
}

export function createRepoLocalAttachService(options: {
  readonly root: string;
  readonly capabilities: ResourceCapabilityStore;
  readonly hooks?: RepoLocalAttachHooks | undefined;
  readonly storeClock?: StoreClock | undefined;
  readonly maxStoreBytes?: number | undefined;
}): RepoLocalAttachService {
  const { capabilities, hooks, storeClock } = options;
  const maxStoreBytes = options.maxStoreBytes ?? DEFAULT_MAX_STORE_BYTES;
  const store = createRecordStore({ root: options.root });

  const readBinding = (key: RepoLocalBindingKey) =>
    store.read(repoLocalBindingPath(key), repoLocalBindingGuard(key), { failClosedOnQuarantine: true });
  const peekBinding = (key: RepoLocalBindingKey) =>
    store.read(repoLocalBindingPath(key), repoLocalBindingGuard(key), { failClosedOnQuarantine: true, quarantine: false });

  const authorized = (credential: string, workspaceId: string, historyBindingId?: string): boolean =>
    capabilities.authorize(credential, {
      capability: "workspace-manage-history",
      action: "relink",
      resources: [
        { kind: "workspace", id: workspaceId },
        ...(historyBindingId === undefined ? [] : [{ kind: "history-binding" as const, id: historyBindingId }]),
      ],
    }).ok;

  async function inspectStore(repoRoot: string, historyBindingId: string): Promise<{ readonly digest: string } | { readonly reason: "STORE_INVALID" | "STORE_CHANGED" }> {
    const graftDir = path.join(repoRoot, ".graft");
    const providerDir = path.join(graftDir, "history", historyBindingId, "provider");
    try {
      for (const dir of [graftDir, path.join(graftDir, "history"), path.join(graftDir, "history", historyBindingId), providerDir]) {
        assertRealOwnedDir(await fsp.lstat(dir));
      }
      const digest = await withStableRepoLocalStore(providerDir, () => digestStore(providerDir, maxStoreBytes), {
        trustedRoot: graftDir,
        ...(storeClock === undefined ? {} : { clock: storeClock }),
      });
      return { digest };
    } catch (error: unknown) {
      return { reason: error instanceof RepoLocalStoreChangedError ? "STORE_CHANGED" : "STORE_INVALID" };
    }
  }

  /** Read the claim, then prove the incarnation and the store content. Never writes. */
  async function inspect(input: RepoLocalAttachInput, firstPass: boolean): Promise<Inspected> {
    const fail = (reason: RepoLocalAttachRefusal): Inspected => ({ ok: false, reason });
    const manifest = await readRepoLocalManifestFile(input.repoRoot);
    if (manifest.status === "absent") return fail("MANIFEST_ABSENT");
    if (manifest.status === "invalid") return fail("MANIFEST_INVALID");
    const claims: Claims = {
      historyBindingId: manifest.manifest.providerDir.split("/")[1] ?? "",
      historyStoreId: manifest.manifest.historyStoreId,
      providerKind: manifest.manifest.provider.kind,
      providerAdapter: manifest.manifest.provider.adapter,
    };
    if (firstPass) await hooks?.afterClaims?.();
    if (!authorized(input.credential, input.workspaceId, claims.historyBindingId)) return fail("NOT_AUTHORIZED");
    if (claims.historyStoreId !== input.expectedHistoryStoreId) return fail("STORE_ID_MISMATCH");

    const incarnation = await store.read(
      `workspaces/${input.workspaceId}/incarnations/${input.incarnationId}/metadata.json`,
      (v): v is IncarnationRecord =>
        isIncarnationRecord(v) && v.workspaceId === input.workspaceId && v.incarnationId === input.incarnationId,
      { failClosedOnQuarantine: true, quarantine: false },
    );
    if (incarnation.status !== "ok" || incarnation.data.incarnationStatus !== "confirmed") return fail(firstPass ? "INCARNATION_NOT_CONFIRMED" : "INCARNATION_CHANGED");
    let realRoot: string;
    try { realRoot = await fsp.realpath(input.repoRoot); } catch { return fail("STORE_INVALID"); }
    if (realRoot !== incarnation.data.evidence.canonicalRoot) return fail("INCARNATION_ROOT_MISMATCH");

    const content = await inspectStore(input.repoRoot, claims.historyBindingId);
    return "digest" in content ? { ok: true, claims, digest: content.digest } : fail(content.reason);
  }

  async function run(raw: unknown, write: boolean): Promise<RepoLocalAttachResult | RepoLocalValidateResult> {
    const input = snapshotInput(raw);
    if (input === undefined) return { status: "refused", reason: "INVALID_INPUT" };
    const deny: RepoLocalAttachResult = { status: "refused", reason: "NOT_AUTHORIZED" };
    if (!authorized(input.credential, input.workspaceId)) return deny;
    /** Re-check authorization before returning anything that reveals store state. */
    const refuse = async (reason: RepoLocalAttachRefusal, historyBindingId?: string): Promise<RepoLocalAttachResult> => {
      await hooks?.beforeRefusal?.();
      return !authorized(input.credential, input.workspaceId, historyBindingId) ? deny : { status: "refused", reason };
    };
    const project = <S extends "valid" | "attached" | "already-attached">(status: S, c: Claims, digest: string):
      { readonly status: S } & RepoLocalAttachment => ({
      status, workspaceId: input.workspaceId, historyBindingId: c.historyBindingId, historyStoreId: c.historyStoreId,
      incarnationId: input.incarnationId, storeDigest: digest,
    });

    const first = await inspect(input, true);
    if (!first.ok) return first.reason === "NOT_AUTHORIZED" ? deny : refuse(first.reason);
    const { claims, digest } = first;
    const key: RepoLocalBindingKey = { workspaceId: input.workspaceId, historyBindingId: claims.historyBindingId };
    const sameMapping = (data: RepoLocalBindingRecord): boolean => data.historyStoreId === claims.historyStoreId
      && data.provider.kind === claims.providerKind && data.provider.adapter === claims.providerAdapter;

    const existing = await peekBinding(key);
    if (existing.status === "quarantined") return refuse("BINDING_QUARANTINED", claims.historyBindingId);
    if (existing.status === "ok" && !sameMapping(existing.data)) return refuse("BINDING_CONFLICT", claims.historyBindingId);
    if (!write) return project("valid", claims, digest);
    if (existing.status === "ok") return project("already-attached", claims, digest);

    await hooks?.beforeWrite?.();
    const recheck = async (): Promise<RepoLocalAttachResult | undefined> => {
      const again = await inspect(input, false);
      if (!again.ok) {
        if (again.reason === "NOT_AUTHORIZED") return deny;
        // Anything that held a moment ago and no longer does is a change, not a first refusal.
        return refuse(again.reason.startsWith("INCARNATION_") ? "INCARNATION_CHANGED" : "STORE_CHANGED", claims.historyBindingId);
      }
      const same = again.claims.historyBindingId === claims.historyBindingId && again.claims.historyStoreId === claims.historyStoreId
        && again.claims.providerKind === claims.providerKind && again.claims.providerAdapter === claims.providerAdapter
        && again.digest === digest;
      return same ? undefined : refuse("STORE_CHANGED", claims.historyBindingId);
    };
    const before = await recheck();
    if (before !== undefined) return before;

    const record: RepoLocalBindingRecord = {
      schemaVersion: 1, workspaceId: key.workspaceId, historyBindingId: key.historyBindingId,
      historyStoreId: claims.historyStoreId, storage: "repo-local",
      provider: { kind: claims.providerKind, adapter: claims.providerAdapter } as RepoLocalBindingRecord["provider"],
    };
    let status: "attached" | "already-attached" = "attached";
    try {
      await store.write(repoLocalBindingPath(key), record, { expectedGeneration: 0, failClosedOnQuarantine: true });
    } catch (error: unknown) {
      if (error instanceof RecordQuarantinedError) return refuse("BINDING_QUARANTINED", claims.historyBindingId);
      if (!(error instanceof RecordGenerationConflictError)) throw error;
      const rival = await peekBinding(key);
      if (rival.status === "quarantined") return refuse("BINDING_QUARANTINED", claims.historyBindingId);
      if (rival.status !== "ok" || !sameMapping(rival.data)) return refuse("BINDING_CONFLICT", claims.historyBindingId);
      status = "already-attached";
    }
    await hooks?.afterWrite?.();
    // The record is inert if the world moved: it is not reported as attached.
    const after = await recheck();
    return after ?? project(status, claims, digest);
  }

  return {
    attach: (input) => run(input, true) as Promise<RepoLocalAttachResult>,
    validate: (input) => run(input, false) as Promise<RepoLocalValidateResult>,
    readBinding,
  };
}
