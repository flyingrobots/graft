// Consent authority records (G5.5): binding-authoritative consent kept apart
// from optional audit receipts. See docs/design/SURFACE_g5-5-consent-authority.md.

import { isDeepStrictEqual } from "node:util";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { createHistoryBindingService, type ConsentScope } from "./history-binding.js";
import type { ConsentAuthorityKey, JsonObject, RecordRepositories } from "./record-repositories.js";
import { RecordGenerationConflictError, type RecordReadResult, type RecordStore } from "./record-store.js";

const RECEIPT_ID = /^[a-z][a-z0-9_]{2,127}$/;
const RECEIPT_FILE = /^([a-z][a-z0-9_]{2,127})\.json(\.quarantine\..+)?$/;
const RETRIES = 50;
const DAY_MS = 86_400_000;

export interface ConsentAuthorityRecord extends JsonObject {
  readonly schemaVersion: 1;
  readonly consentAuthorityRecordId: string;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly trackingScopeId: string;
  readonly grantedAt: string;
  readonly state: "granted" | "revoked";
  readonly revokedAt?: string;
}

export interface GrantInput {
  readonly consentAuthorityRecordId: string;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly trackingScopeId: string;
}

export interface AuditReceipt extends JsonObject {
  readonly receiptId: string;
  readonly workspaceId: string;
  readonly consentAuthorityRecordId: string;
  readonly recordedAt: string;
  readonly retentionDays: number;
  readonly containsAbsolutePaths: false;
}

export type VerifyResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: "ABSENT" | "REVOKED" | "QUARANTINED" | "SCOPE_MISMATCH" };

export type PruneResult =
  | { readonly prunable: true }
  | { readonly prunable: false; readonly reason: "BINDING_EXISTS"; readonly historyBindingIds: readonly string[] }
  | { readonly prunable: false; readonly reason: "BINDING_UNREADABLE"; readonly historyBindingIds: readonly string[] };

export type ResidualRecord =
  | {
    readonly kind: "consent-audit";
    readonly retentionDays: number;
    readonly containsAbsolutePaths: false;
  }
  /** A receipt that is quarantined or malformed: its workspace and retention cannot be read. */
  | { readonly kind: "consent-audit-unreadable"; readonly receiptId: string };

export interface ReconcileReport {
  readonly paused: readonly string[];
  readonly unreadable: readonly string[];
}

export interface ConsentAuthority {
  grant(input: GrantInput): Promise<void>;
  get(key: ConsentAuthorityKey): Promise<RecordReadResult<ConsentAuthorityRecord>>;
  verify(workspaceId: string, consentAuthorityRecordId: string, scope?: ConsentScope): Promise<VerifyResult>;
  /** Marks the authority revoked, then pauses every binding that cites it. Idempotent. */
  revoke(key: ConsentAuthorityKey): Promise<void>;
  /** Startup repair: pauses active bindings whose authority is no longer valid. */
  reconcile(workspaceId: string): Promise<ReconcileReport>;
  /** Pass as the history binding service's consent gate. */
  readonly gate: (workspaceId: string, consentAuthorityRecordId: string, scope: ConsentScope) => Promise<boolean>;
  checkPrunable(key: ConsentAuthorityKey): Promise<PruneResult>;
  recordAudit(receipt: AuditReceipt): Promise<void>;
  residualRecords(workspaceId: string): Promise<readonly ResidualRecord[]>;
  auditExpired(receipt: AuditReceipt, at: Date): boolean;
}

export interface ConsentAuthorityOptions {
  readonly store: RecordStore;
  readonly repos: RecordRepositories;
  readonly now: () => Date;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isTyped(v: unknown, kind: IdKind): boolean {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
}
function isIso(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
}
function onlyKeys(v: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(v).every((k) => allowed.includes(k));
}

const AUTHORITY_KEYS = [
  "schemaVersion", "consentAuthorityRecordId", "workspaceId", "incarnationId",
  "trackingScopeId", "grantedAt", "state", "revokedAt",
];
const RECEIPT_KEYS = [
  "receiptId", "workspaceId", "consentAuthorityRecordId", "recordedAt", "retentionDays", "containsAbsolutePaths",
];

export function isAuthority(v: unknown): v is ConsentAuthorityRecord {
  if (!isObject(v) || !onlyKeys(v, AUTHORITY_KEYS)) return false;
  if (v["schemaVersion"] !== 1) return false;
  if (!isTyped(v["consentAuthorityRecordId"], "consentAuthority") || !isTyped(v["workspaceId"], "workspace")
    || !isTyped(v["incarnationId"], "incarnation") || !isTyped(v["trackingScopeId"], "trackingScope")
    || !isIso(v["grantedAt"])) return false;
  if (v["state"] === "granted") return v["revokedAt"] === undefined;
  return v["state"] === "revoked" && isIso(v["revokedAt"]);
}

export function isReceipt(v: unknown): v is AuditReceipt {
  return isObject(v) && onlyKeys(v, RECEIPT_KEYS)
    && typeof v["receiptId"] === "string" && RECEIPT_ID.test(v["receiptId"])
    && isTyped(v["workspaceId"], "workspace") && isTyped(v["consentAuthorityRecordId"], "consentAuthority")
    && isIso(v["recordedAt"])
    && Number.isSafeInteger(v["retentionDays"]) && (v["retentionDays"] as number) >= 1 && (v["retentionDays"] as number) <= 3650
    && v["containsAbsolutePaths"] === false;
}

export function createConsentAuthority(options: ConsentAuthorityOptions): ConsentAuthority {
  const { store, repos, now } = options;
  const bindings = createHistoryBindingService(repos, now);

  async function read(key: ConsentAuthorityKey): Promise<RecordReadResult<ConsentAuthorityRecord>> {
    const result = await repos.consentAuthorities.get(key);
    if (result.status !== "ok") return result;
    if (!isAuthority(result.data)) {
      return {
        status: "quarantined",
        quarantinePath: `consent-authority/${key.consentAuthorityRecordId}.json`,
        reason: "record violates the consent authority model",
      };
    }
    return { status: "ok", generation: result.generation, data: result.data };
  }

  async function verify(workspaceId: string, consentAuthorityRecordId: string, scope?: ConsentScope): Promise<VerifyResult> {
    if (!isTyped(workspaceId, "workspace") || !isTyped(consentAuthorityRecordId, "consentAuthority")) {
      return { valid: false, reason: "ABSENT" };
    }
    const r = await read({ workspaceId, consentAuthorityRecordId });
    if (r.status === "absent") return { valid: false, reason: "ABSENT" };
    if (r.status === "quarantined") return { valid: false, reason: "QUARANTINED" };
    if (r.data.state !== "granted") return { valid: false, reason: "REVOKED" };
    if (scope !== undefined
      && (r.data.incarnationId !== scope.incarnationId || r.data.trackingScopeId !== scope.trackingScopeId)) {
      return { valid: false, reason: "SCOPE_MISMATCH" };
    }
    return { valid: true };
  }

  /** Bindings of a workspace, each with the authority it cites (undefined when unreadable). */
  async function workspaceBindings(workspaceId: string): Promise<{ id: string; cites: string | undefined }[]> {
    const listed = await repos.historyBindingIds(workspaceId);
    const out: { id: string; cites: string | undefined }[] = [];
    for (const id of listed.ids) {
      const r = await repos.historyBindings.get({ workspaceId, historyBindingId: id });
      const cites = r.status === "ok" ? r.data["consentAuthorityRecordId"] : undefined;
      out.push({ id, cites: typeof cites === "string" ? cites : undefined });
    }
    // A quarantined binding may still cite this authority: it is a blocker, never ignorable.
    for (const id of listed.quarantined) out.push({ id, cites: undefined });
    return out;
  }

  async function pauseCiting(workspaceId: string, only: (cites: string) => boolean): Promise<ReconcileReport> {
    const paused: string[] = [];
    const unreadable: string[] = [];
    for (const b of await workspaceBindings(workspaceId)) {
      if (b.cites === undefined) { unreadable.push(b.id); continue; }
      if (!only(b.cites)) continue;
      const key = { workspaceId, historyBindingId: b.id };
      const q = await bindings.query(key);
      if (q.status === "quarantined") { unreadable.push(b.id); continue; }
      if (q.status === "absent") continue;
      if (q.binding.lifecycle === "paused" && q.binding.pauseReason === "consent-revoked") continue;
      await bindings.pause(key, "consent-revoked");
      paused.push(b.id);
    }
    return { paused, unreadable };
  }

  return {
    async grant(input) {
      const record: ConsentAuthorityRecord = {
        schemaVersion: 1,
        consentAuthorityRecordId: input.consentAuthorityRecordId,
        workspaceId: input.workspaceId,
        incarnationId: input.incarnationId,
        trackingScopeId: input.trackingScopeId,
        grantedAt: now().toISOString(),
        state: "granted",
      };
      if (!isAuthority(record)) throw new Error("Invalid consent authority input");
      const key = { workspaceId: input.workspaceId, consentAuthorityRecordId: input.consentAuthorityRecordId };
      try {
        await repos.consentAuthorities.create(key, record);
      } catch (error: unknown) {
        if (!(error instanceof RecordGenerationConflictError)) throw error;
        const existing = await read(key);
        if (existing.status !== "ok") throw error;
        const same = existing.data.incarnationId === input.incarnationId
          && existing.data.trackingScopeId === input.trackingScopeId;
        if (!same) throw new Error("A different consent authority already exists under this ID", { cause: error });
      }
    },

    get: read,
    verify,
    gate: async (workspaceId, id, scope) => (await verify(workspaceId, id, scope)).valid,

    async revoke(key) {
      for (let attempt = 0; attempt < RETRIES; attempt += 1) {
        const current = await read(key);
        if (current.status === "absent") throw new Error("Consent authority does not exist");
        if (current.status === "quarantined") throw new Error(`Consent authority is quarantined: ${current.reason}`);
        if (current.data.state === "revoked") break;
        try {
          await repos.consentAuthorities.update(
            key, { ...current.data, state: "revoked", revokedAt: now().toISOString() }, current.generation);
          break;
        } catch (error: unknown) {
          if (!(error instanceof RecordGenerationConflictError)) throw error;
          if (attempt === RETRIES - 1) throw new Error("Consent authority is too contended to revoke", { cause: error });
        }
      }
      await pauseCiting(key.workspaceId, (cites) => cites === key.consentAuthorityRecordId);
    },

    async reconcile(workspaceId) {
      const invalid = new Set<string>();
      const bs = await workspaceBindings(workspaceId);
      for (const b of bs) {
        if (b.cites !== undefined && !invalid.has(b.cites) && !(await verify(workspaceId, b.cites)).valid) {
          invalid.add(b.cites);
        }
      }
      return pauseCiting(workspaceId, (cites) => invalid.has(cites));
    },

    async checkPrunable(key) {
      const all = await workspaceBindings(key.workspaceId);
      const unreadable = all.filter((b) => b.cites === undefined).map((b) => b.id);
      const citing = all.filter((b) => b.cites === key.consentAuthorityRecordId).map((b) => b.id);
      if (citing.length > 0) return { prunable: false, reason: "BINDING_EXISTS", historyBindingIds: citing };
      if (unreadable.length > 0) return { prunable: false, reason: "BINDING_UNREADABLE", historyBindingIds: unreadable };
      return { prunable: true };
    },

    async recordAudit(receipt) {
      if (!isReceipt(receipt)) throw new Error("Invalid audit receipt");
      try {
        await repos.receipts.create({ receiptId: receipt.receiptId }, receipt);
      } catch (error: unknown) {
        if (!(error instanceof RecordGenerationConflictError)) throw error;
        const existing = await repos.receipts.get({ receiptId: receipt.receiptId });
        if (existing.status !== "ok" || !isDeepStrictEqual(existing.data, receipt)) {
          throw new Error("A different audit receipt already exists under this ID", { cause: error });
        }
      }
    },

    async residualRecords(workspaceId) {
      const out: ResidualRecord[] = [];
      const seen = new Set<string>();
      for (const name of await store.listNames("consent")) {
        const m = RECEIPT_FILE.exec(name);
        const id = m?.[1];
        if (id === undefined) continue;
        if (m?.[2] !== undefined) {
          // A quarantined sibling: its workspace and retention cannot be read.
          if (!seen.has(id)) { seen.add(id); out.push({ kind: "consent-audit-unreadable", receiptId: id }); }
          continue;
        }
        const r = await repos.receipts.get({ receiptId: id });
        if (r.status === "quarantined" || (r.status === "ok" && !isReceipt(r.data))) {
          if (seen.has(id)) continue;
          seen.add(id);
          out.push({ kind: "consent-audit-unreadable", receiptId: id });
        } else if (r.status === "ok" && isReceipt(r.data) && r.data.workspaceId === workspaceId) {
          out.push({ kind: "consent-audit", retentionDays: r.data.retentionDays, containsAbsolutePaths: false });
        }
      }
      return out;
    },

    auditExpired: (receipt, at) => Date.parse(receipt.recordedAt) + receipt.retentionDays * DAY_MS <= at.getTime(),
  };
}
