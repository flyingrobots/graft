import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import type { HistoryBindingKey, JsonObject, RecordRepositories } from "./record-repositories.js";
import { RecordGenerationConflictError, type RecordReadResult } from "./record-store.js";

export type HistoryLifecycle = "active" | "paused";
export type HistoryAvailability = "readable" | "unavailable" | "corrupt";
export type PauseReason = "operator" | "authority-expired" | "corruption" | "consent-revoked" | "consent-unverified";

export interface HistoryScope {
  readonly root: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}
export interface HistoryWatermark {
  readonly observedAt: string;
  readonly commit?: string | undefined;
  readonly sequence?: number | undefined;
}
export interface CoveragePoint {
  readonly commit?: string | undefined;
  readonly observedAt?: string | undefined;
}
export interface HistoryCoverage {
  readonly basis: "git-history" | "observed-events" | "hybrid";
  readonly from?: CoveragePoint | undefined;
  readonly through?: CoveragePoint | undefined;
  readonly continuity: "continuous" | "gapped" | "unknown";
}
export interface HistoryProvider {
  readonly kind: "echo-native" | "git-warp-imported" | "fallback-translated";
  readonly adapter: "echo" | "git-warp-import" | "git-warp-fallback";
}

export interface HistoryBindingInput {
  readonly historyBindingId: string;
  readonly historyStoreId: string;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly trackingScopeId: string;
  readonly scope: HistoryScope;
  readonly storage: "graft-managed";
  readonly provider: HistoryProvider;
  readonly watermark: HistoryWatermark;
  readonly coverage: HistoryCoverage;
  readonly trackingAuthorizationRef: string;
  readonly consentAuthorityRecordId: string;
  readonly consentAuditReceiptId?: string | undefined;
  /** When the authority behind maintenance lapses; absent means no expiry. */
  readonly authorityExpiresAt?: string | undefined;
}

export interface HistoryBinding extends HistoryBindingInput, JsonObject {
  readonly schemaVersion: 1;
  readonly lifecycle: HistoryLifecycle;
  readonly availability: HistoryAvailability;
  readonly pauseReason?: PauseReason | undefined;
}

export type HistoryQueryResult =
  | { readonly status: "absent" }
  | { readonly status: "readable"; readonly frozen: boolean; readonly binding: HistoryBinding }
  | { readonly status: "unavailable"; readonly binding: HistoryBinding }
  | { readonly status: "corrupt"; readonly binding: HistoryBinding }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export type StoreOwnerResult =
  | { readonly status: "free" }
  | { readonly status: "bound"; readonly historyBindingId: string; readonly workspaceId: string }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

/** A physical history store is already owned by another logical binding. */
export class HistoryStoreBoundError extends Error {
  public constructor(public readonly historyStoreId: string, public readonly ownerBindingId: string) {
    super(`History store ${historyStoreId} is already bound to ${ownerBindingId}; one binding owns one store`);
    this.name = "HistoryStoreBoundError";
  }
}

export interface StoreClaim extends JsonObject {
  readonly historyStoreId: string;
  readonly historyBindingId: string;
  readonly workspaceId: string;
  readonly state: "claimed" | "released";
}

export function isClaim(v: unknown): v is StoreClaim {
  return isObject(v) && isTyped(v["historyStoreId"], "historyStore") && isTyped(v["historyBindingId"], "historyBinding")
    && isTyped(v["workspaceId"], "workspace") && (v["state"] === "claimed" || v["state"] === "released");
}

/** A readable verdict racing a corruption mark loses: corruption is final, not an error. */
function corruptIsFinal(error: unknown): void {
  if (!(error instanceof HistoryCorruptError)) throw error;
}

/** The binding is corrupt, so the requested recovery is refused. */
export class HistoryCorruptError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "HistoryCorruptError";
  }
}

export interface HistoryUpdate {
  readonly watermark: HistoryWatermark;
  readonly coverage: HistoryCoverage;
}

const RETRIES = 50;
const AUTH_REF = /^[a-z][a-z0-9_]{2,127}$/;
const COMMIT = /^[0-9a-zA-Z._-]{1,128}$/;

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
/** A root is workspace-relative; "" is the workspace root (a repository-wide binding). */
function isRelativeRoot(v: unknown): boolean {
  if (typeof v !== "string" || v.startsWith("/") || v.includes("\\") || v.includes("\0")) return false;
  return !v.split("/").some((part) => part === "..");
}
function isGlobList(v: unknown): v is readonly string[] {
  return Array.isArray(v) && v.every((g) => typeof g === "string" && g !== "" && !g.startsWith("/") && !g.split("/").includes(".."));
}
function isScope(v: unknown): boolean {
  return isObject(v) && isRelativeRoot(v["root"]) && isGlobList(v["include"]) && isGlobList(v["exclude"]);
}
function isOptCommit(v: unknown): boolean {
  return v === undefined || (typeof v === "string" && COMMIT.test(v));
}
function isOptIso(v: unknown): boolean {
  return v === undefined || isIso(v);
}
export function isWatermark(v: unknown): v is HistoryWatermark {
  return isObject(v) && isIso(v["observedAt"]) && isOptCommit(v["commit"])
    && (v["sequence"] === undefined || (Number.isSafeInteger(v["sequence"]) && (v["sequence"] as number) >= 0));
}
function isPoint(v: unknown): boolean {
  return v === undefined || (isObject(v) && isOptCommit(v["commit"]) && isOptIso(v["observedAt"]));
}
export function isCoverage(v: unknown): v is HistoryCoverage {
  return isObject(v)
    && (v["basis"] === "git-history" || v["basis"] === "observed-events" || v["basis"] === "hybrid")
    && (v["continuity"] === "continuous" || v["continuity"] === "gapped" || v["continuity"] === "unknown")
    && isPoint(v["from"]) && isPoint(v["through"]);
}
function isProvider(v: unknown): v is HistoryProvider {
  return isObject(v)
    && (v["kind"] === "echo-native" || v["kind"] === "git-warp-imported" || v["kind"] === "fallback-translated")
    && (v["adapter"] === "echo" || v["adapter"] === "git-warp-import" || v["adapter"] === "git-warp-fallback");
}

function inputProblem(v: unknown): string | undefined {
  if (!isObject(v)) return "not an object";
  const checks: readonly [string, boolean][] = [
    ["historyBindingId", isTyped(v["historyBindingId"], "historyBinding")],
    ["historyStoreId", isTyped(v["historyStoreId"], "historyStore")],
    ["workspaceId", isTyped(v["workspaceId"], "workspace")],
    ["incarnationId", isTyped(v["incarnationId"], "incarnation")],
    ["trackingScopeId", isTyped(v["trackingScopeId"], "trackingScope")],
    ["scope", isScope(v["scope"])],
    ["storage", v["storage"] === "graft-managed"],
    ["provider", isProvider(v["provider"])],
    ["watermark", isWatermark(v["watermark"])],
    ["coverage", isCoverage(v["coverage"])],
    ["trackingAuthorizationRef", typeof v["trackingAuthorizationRef"] === "string" && AUTH_REF.test(v["trackingAuthorizationRef"])],
    ["consentAuthorityRecordId", isTyped(v["consentAuthorityRecordId"], "consentAuthority")],
    ["consentAuditReceiptId", v["consentAuditReceiptId"] === undefined
      || (typeof v["consentAuditReceiptId"] === "string" && AUTH_REF.test(v["consentAuditReceiptId"]))],
    ["authorityExpiresAt", isOptIso(v["authorityExpiresAt"])],
  ];
  return checks.find(([, ok]) => !ok)?.[0];
}

export function isBinding(v: unknown): v is HistoryBinding {
  if (inputProblem(v) !== undefined || !isObject(v)) return false;
  if (v["schemaVersion"] !== 1) return false;
  const { lifecycle, availability, pauseReason } = v;
  if (lifecycle === "active") {
    return (availability === "readable" || availability === "unavailable") && pauseReason === undefined;
  }
  if (lifecycle === "paused") {
    return (availability === "readable" || availability === "unavailable" || availability === "corrupt")
      && (pauseReason === "operator" || pauseReason === "authority-expired" || pauseReason === "corruption" || pauseReason === "consent-revoked" || pauseReason === "consent-unverified");
  }
  return false;
}

export interface HistoryBindingService {
  activate(input: HistoryBindingInput): Promise<void>;
  query(key: HistoryBindingKey): Promise<HistoryQueryResult>;
  /** Which binding owns a physical store, if any. */
  storeOwner(historyStoreId: string): Promise<StoreOwnerResult>;
  update(key: HistoryBindingKey, update: HistoryUpdate): Promise<void>;
  pause(key: HistoryBindingKey, reason?: "operator" | "consent-revoked" | "authority-expired"): Promise<void>;
  resume(
    key: HistoryBindingKey,
    options?: { readonly authorityExpiresAt?: string; readonly expectedGeneration?: number },
  ): Promise<void>;
  markUnavailable(key: HistoryBindingKey): Promise<void>;
  markCorrupt(key: HistoryBindingKey): Promise<void>;
  /** Recover `unavailable` to `readable`; lifecycle is untouched and corruption is refused. */
  markReadable(key: HistoryBindingKey): Promise<void>;
  /**
   * Apply a store health probe. A probe that throws or returns an unknown verdict counts as
   * `unavailable`; a corrupt binding is never recovered by a probe.
   */
  assess(key: HistoryBindingKey, probe: AvailabilityProbe): Promise<HistoryQueryResult>;
}

export type AvailabilityProbe = () => Promise<HistoryAvailability>;

/** The incarnation and tracking scope a binding covers; consent is valid only for these. */
export interface ConsentScope {
  readonly incarnationId: string;
  readonly trackingScopeId: string;
}

/** Whether the cited consent authority is currently valid for the workspace and scope. */
export type ConsentGate = (
  workspaceId: string,
  consentAuthorityRecordId: string,
  scope: ConsentScope,
) => Promise<boolean>;

export function createHistoryBindingService(
  repos: RecordRepositories,
  clock: () => Date = () => new Date(),
  consentGate?: ConsentGate,
): HistoryBindingService {
  const repo = repos.historyBindings;
  const claims = {
    get: async (k: { historyStoreId: string }): Promise<RecordReadResult<StoreClaim>> => {
      const r = await repos.historyStoreClaims.get(k);
      if (r.status !== "ok") return r;
      return isClaim(r.data)
        ? { status: "ok", generation: r.generation, data: r.data }
        : { status: "quarantined", quarantinePath: `history-stores/${k.historyStoreId}.json`, reason: "claim violates the store model" };
    },
    create: (k: { historyStoreId: string }, d: StoreClaim) => repos.historyStoreClaims.create(k, d),
    update: (k: { historyStoreId: string }, d: StoreClaim, g: number) => repos.historyStoreClaims.update(k, d, g),
  };

  /** Release a claim this activation wrote, so a failed activation does not strand the store. */
  async function release(k: { historyStoreId: string }, claim: StoreClaim, generation: number): Promise<void> {
    try {
      await claims.update(k, { ...claim, state: "released" }, generation);
    } catch {
      // Best effort: an unreleased claim only blocks other bindings and is healed by a retry of this one.
    }
  }

  /** True when the binding now exists on this store, so its claim must stay held. */
  async function bindingHoldsStore(k: HistoryBindingKey, historyStoreId: string): Promise<boolean> {
    const current = await repo.get(k);
    if (current.status === "absent") return false;
    if (current.status !== "ok") return true; // unreadable: fail closed, keep the claim
    return current.data["historyStoreId"] === historyStoreId;
  }

  const expired = (b: HistoryBinding): boolean =>
    b.authorityExpiresAt !== undefined && Date.parse(b.authorityExpiresAt) <= clock().getTime();

  const strip = (b: HistoryBinding): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...b };
    if (copy["pauseReason"] === undefined) delete copy["pauseReason"];
    return copy;
  };

  const expire = (b: HistoryBinding): HistoryBinding =>
    b.lifecycle === "active" && expired(b) ? { ...b, lifecycle: "paused", pauseReason: "authority-expired" } : b;

  /** Reads through the binding schema: a record that parses but breaks the model is untrusted. */
  async function read(key: HistoryBindingKey): Promise<RecordReadResult<HistoryBinding>> {
    const result = await repo.get(key);
    if (result.status !== "ok") return result;
    if (!isBinding(result.data)) {
      // Move it aside so no later reader or writer trusts it; the sibling keeps reads closed.
      const moved = await repos.quarantineHistoryBinding(key, "record violates the history binding model");
      return {
        status: "quarantined",
        quarantinePath: moved.status === "quarantined" ? moved.quarantinePath : `history-bindings/${key.historyBindingId}.json`,
        reason: "record violates the history binding model",
      };
    }
    return { status: "ok", generation: result.generation, data: result.data };
  }

  /** Read-modify-write on the record generation; `change` returns the next binding or undefined for no-op. */
  async function mutate(
    key: HistoryBindingKey,
    change: (current: HistoryBinding) => HistoryBinding | undefined,
    expectedGeneration?: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const current = await read(key);
      if (current.status === "absent") throw new Error("History binding does not exist");
      if (current.status === "quarantined") throw new Error(`History binding is quarantined: ${current.reason}`);
      // A caller-supplied generation is a fence: a change since it was read is a lost race, never retried.
      if (expectedGeneration !== undefined && current.generation !== expectedGeneration) {
        throw new RecordGenerationConflictError(
          `history-bindings/${key.historyBindingId}.json`, expectedGeneration, current.generation);
      }
      const binding = current.data;
      const next = change(binding);
      if (next === undefined) return;
      try {
        await repo.update(key, strip(next), current.generation);
        return;
      } catch (error: unknown) {
        if (!(error instanceof RecordGenerationConflictError)) throw error;
      }
    }
    throw new Error("History binding is too contended to update");
  }

  /** Persist an expiry pause once, then report the stored state. */
  async function enforceExpiry(key: HistoryBindingKey): Promise<void> {
    const current = await read(key);
    if (current.status !== "ok") return;
    if (expire(current.data) === current.data) return;
    await mutate(key, (b) => { const n = expire(b); return n === b ? undefined : n; });
  }

  /** Re-check consent after an active write; if revoked meanwhile, pause the binding and refuse. */
  async function fenceConsent(key: HistoryBindingKey, consentAuthorityRecordId: string, scope: ConsentScope): Promise<void> {
    if (consentGate === undefined) return;
    let ok: boolean;
    try {
      ok = await consentGate(key.workspaceId, consentAuthorityRecordId, scope);
    } catch (error: unknown) {
      // Consent could not be verified: fail closed, then surface the gate's error.
      await mutate(key, (b) =>
        b.lifecycle === "paused" ? undefined : { ...b, lifecycle: "paused", pauseReason: "consent-unverified" });
      throw error;
    }
    if (ok) return;
    await mutate(key, (b) =>
      b.lifecycle === "paused" ? undefined : { ...b, lifecycle: "paused", pauseReason: "consent-revoked" });
    throw new Error("History binding consent authority was revoked concurrently; the binding is paused");
  }

  return {
    async activate(input) {
      const problem = inputProblem(input);
      if (problem !== undefined) throw new Error(`Invalid history binding: ${problem}`);
      const key = { workspaceId: input.workspaceId, historyBindingId: input.historyBindingId };
      if (consentGate !== undefined && !(await consentGate(input.workspaceId, input.consentAuthorityRecordId, input))) {
        throw new Error("Refusing to activate: consent authority is not valid");
      }
      const storeKey = { historyStoreId: input.historyStoreId };
      // One logical binding = one store: an existing binding never claims another store.
      const existing = await repo.get(key);
      if (existing.status !== "absent") {
        throw new RecordGenerationConflictError(
          `history-bindings/${input.historyBindingId}.json`, 0, existing.status === "ok" ? existing.generation : -1);
      }
      const claim: StoreClaim = {
        historyStoreId: input.historyStoreId,
        historyBindingId: input.historyBindingId,
        workspaceId: input.workspaceId,
        state: "claimed",
      };
      await repos.withHistoryStoreLock(storeKey, async (hold) => {
        // Claim the physical store first; the create/CAS write lets exactly one claimer win.
        let fresh: number | undefined;
        for (let attempt = 0; fresh === undefined; attempt += 1) {
          if (attempt >= RETRIES) throw new Error("History store claim is too contended");
          const current = await claims.get(storeKey);
          if (current.status === "quarantined") throw new Error(`History store claim is quarantined: ${current.reason}`);
          try {
            if (current.status === "absent") {
              fresh = (await claims.create(storeKey, claim)).generation;
            } else if (current.data.state === "released") {
              fresh = (await claims.update(storeKey, claim, current.generation)).generation;
            } else if (current.data.historyBindingId === input.historyBindingId
              && current.data.workspaceId === input.workspaceId) {
              break; // our own claim from an interrupted activation: finish it
            } else {
              throw new HistoryStoreBoundError(input.historyStoreId, current.data.historyBindingId);
            }
          } catch (error: unknown) {
            if (!(error instanceof RecordGenerationConflictError)) throw error;
          }
        }
        // A forget may have taken a stale lock over and removed the claim. The claim is not released
        // here: a retry that took the lock over may be relying on it.
        if (!(await hold.renew())) throw new Error("History store lock was lost; refusing to create the binding");
        const record: HistoryBinding = { ...input, schemaVersion: 1, lifecycle: "active", availability: "readable" };
        try {
          await repo.create(key, strip(record));
        } catch (error: unknown) {
          if (fresh !== undefined && !(await bindingHoldsStore(key, input.historyStoreId))) {
            await release(storeKey, claim, fresh);
          }
          throw error;
        }
      });
      // Fence: a revoke may have landed between the check and the write above.
      await fenceConsent(key, input.consentAuthorityRecordId, input);
    },

    async storeOwner(historyStoreId) {
      const current = await claims.get({ historyStoreId });
      if (current.status === "quarantined") return current;
      if (current.status === "absent" || current.data.state === "released") return { status: "free" };
      return { status: "bound", historyBindingId: current.data.historyBindingId, workspaceId: current.data.workspaceId };
    },

    async query(key) {
      await enforceExpiry(key);
      const result = await read(key);
      if (result.status === "absent") return { status: "absent" };
      if (result.status === "quarantined") return result;
      const binding = result.data;
      if (binding.availability === "unavailable") return { status: "unavailable", binding };
      if (binding.availability === "corrupt") return { status: "corrupt", binding };
      return { status: "readable", frozen: binding.lifecycle === "paused", binding };
    },

    async update(key, update) {
      if (!isWatermark(update.watermark) || !isCoverage(update.coverage)) {
        throw new Error("Invalid history update");
      }
      // Persist an expiry pause first so a lapsed authority never maintains history.
      await enforceExpiry(key);
      await mutate(key, (b) => {
        if (b.lifecycle !== "active") {
          const why = b.pauseReason === "authority-expired" ? "its authority expired" : "it is paused";
          throw new Error(`History binding is paused (${why}); refusing to update it`);
        }
        if (b.availability !== "readable") throw new Error("History binding is not readable; refusing to update it");
        if (Date.parse(update.watermark.observedAt) < Date.parse(b.watermark.observedAt)) {
          throw new Error("Watermark cannot move backwards");
        }
        return { ...b, watermark: update.watermark, coverage: update.coverage };
      });
    },

    // A revocation reason replaces a weaker pause reason, but never clears a pause or masks corruption.
    pause: (key, reason = "operator") => mutate(key, (b) => {
      if (b.lifecycle !== "paused") return { ...b, lifecycle: "paused", pauseReason: reason };
      const upgrade = reason === "consent-revoked"
        && (b.pauseReason === "operator" || b.pauseReason === "authority-expired" || b.pauseReason === "consent-unverified");
      if (upgrade) return { ...b, pauseReason: reason };
      // An operator pause on an already-paused binding rewrites it unchanged: the generation still
      // advances, so a resume planned before this pause can no longer apply.
      return reason === "operator" ? { ...b } : undefined;
    }),

    async resume(key, options) {
      if (options?.authorityExpiresAt !== undefined && !isIso(options.authorityExpiresAt)) {
        throw new Error("Invalid authorityExpiresAt");
      }
      if (consentGate !== undefined) {
        const current = await read(key);
        if (current.status === "ok"
          && !(await consentGate(key.workspaceId, current.data.consentAuthorityRecordId, current.data))) {
          throw new Error("History binding consent authority is not valid; refusing to resume");
        }
      }
      await mutate(key, (b) => {
        if (b.availability === "corrupt") throw new Error("History binding is corrupt; refusing to resume it");
        if (b.availability !== "readable") throw new Error("History binding is not readable; refusing to resume it");
        const renewed = options?.authorityExpiresAt === undefined
          ? b : { ...b, authorityExpiresAt: options.authorityExpiresAt };
        if (expired(renewed)) throw new Error("History authority has expired; refusing to resume");
        if (b.lifecycle === "active" && renewed === b) return undefined;
        const { pauseReason: _dropped, ...rest } = renewed;
        return { ...rest, lifecycle: "active" } as HistoryBinding;
      }, options?.expectedGeneration);
      const after = await read(key);
      if (after.status === "ok") await fenceConsent(key, after.data.consentAuthorityRecordId, after.data);
    },

    markUnavailable: (key) => mutate(key, (b) =>
      b.availability !== "readable" ? undefined : { ...b, availability: "unavailable" }),

    markCorrupt: (key) => mutate(key, (b) =>
      b.availability === "corrupt" ? undefined
        : { ...b, lifecycle: "paused", availability: "corrupt", pauseReason: "corruption" }),

    markReadable: (key) => mutate(key, (b) => {
      if (b.availability === "corrupt") throw new HistoryCorruptError("History binding is corrupt; refusing to mark it readable");
      return b.availability === "readable" ? undefined : { ...b, availability: "readable" };
    }),

    async assess(key, probe) {
      let verdict: unknown;
      try {
        verdict = await probe();
      } catch {
        verdict = "unavailable";
      }
      const current = await read(key);
      if (current.status === "ok") {
        if (verdict === "corrupt") await this.markCorrupt(key);
        else if (verdict === "readable") await this.markReadable(key).catch(corruptIsFinal);
        else await this.markUnavailable(key);
      }
      return this.query(key);
    },
  };
}

export { isBinding as isHistoryBinding };
