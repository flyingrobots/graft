import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import type { HistoryBindingKey, JsonObject, RecordRepositories } from "./record-repositories.js";
import { RecordGenerationConflictError, type RecordReadResult } from "./record-store.js";

export type HistoryLifecycle = "active" | "paused";
export type HistoryAvailability = "readable" | "unavailable" | "corrupt";
export type PauseReason = "operator" | "authority-expired" | "corruption";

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
function isRelativeRoot(v: unknown): boolean {
  if (typeof v !== "string" || v === "" || v.startsWith("/") || v.includes("\\") || v.includes("\0")) return false;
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
function isWatermark(v: unknown): v is HistoryWatermark {
  return isObject(v) && isIso(v["observedAt"]) && isOptCommit(v["commit"])
    && (v["sequence"] === undefined || (Number.isSafeInteger(v["sequence"]) && (v["sequence"] as number) >= 0));
}
function isPoint(v: unknown): boolean {
  return v === undefined || (isObject(v) && isOptCommit(v["commit"]) && isOptIso(v["observedAt"]));
}
function isCoverage(v: unknown): v is HistoryCoverage {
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

function isBinding(v: unknown): v is HistoryBinding {
  if (inputProblem(v) !== undefined || !isObject(v)) return false;
  if (v["schemaVersion"] !== 1) return false;
  const { lifecycle, availability, pauseReason } = v;
  if (lifecycle === "active") {
    return (availability === "readable" || availability === "unavailable") && pauseReason === undefined;
  }
  if (lifecycle === "paused") {
    return (availability === "readable" || availability === "unavailable" || availability === "corrupt")
      && (pauseReason === "operator" || pauseReason === "authority-expired" || pauseReason === "corruption");
  }
  return false;
}

export interface HistoryBindingService {
  activate(input: HistoryBindingInput): Promise<void>;
  query(key: HistoryBindingKey): Promise<HistoryQueryResult>;
  update(key: HistoryBindingKey, update: HistoryUpdate): Promise<void>;
  pause(key: HistoryBindingKey): Promise<void>;
  resume(key: HistoryBindingKey, options?: { readonly authorityExpiresAt?: string }): Promise<void>;
  markUnavailable(key: HistoryBindingKey): Promise<void>;
  markCorrupt(key: HistoryBindingKey): Promise<void>;
}

export function createHistoryBindingService(
  repos: RecordRepositories,
  clock: () => Date = () => new Date(),
): HistoryBindingService {
  const repo = repos.historyBindings;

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
      return {
        status: "quarantined",
        quarantinePath: `history-bindings/${key.historyBindingId}.json`,
        reason: "record violates the history binding model",
      };
    }
    return { status: "ok", generation: result.generation, data: result.data };
  }

  /** Read-modify-write on the record generation; `change` returns the next binding or undefined for no-op. */
  async function mutate(
    key: HistoryBindingKey,
    change: (current: HistoryBinding) => HistoryBinding | undefined,
  ): Promise<void> {
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const current = await read(key);
      if (current.status === "absent") throw new Error("History binding does not exist");
      if (current.status === "quarantined") throw new Error(`History binding is quarantined: ${current.reason}`);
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

  return {
    async activate(input) {
      const problem = inputProblem(input);
      if (problem !== undefined) throw new Error(`Invalid history binding: ${problem}`);
      const record: HistoryBinding = { ...input, schemaVersion: 1, lifecycle: "active", availability: "readable" };
      await repo.create(
        { workspaceId: input.workspaceId, historyBindingId: input.historyBindingId },
        strip(record),
      );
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

    pause: (key) => mutate(key, (b) =>
      b.lifecycle === "paused" ? undefined : { ...b, lifecycle: "paused", pauseReason: "operator" }),

    async resume(key, options) {
      if (options?.authorityExpiresAt !== undefined && !isIso(options.authorityExpiresAt)) {
        throw new Error("Invalid authorityExpiresAt");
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
      });
    },

    markUnavailable: (key) => mutate(key, (b) =>
      b.availability !== "readable" ? undefined : { ...b, availability: "unavailable" }),

    markCorrupt: (key) => mutate(key, (b) =>
      b.availability === "corrupt" ? undefined
        : { ...b, lifecycle: "paused", availability: "corrupt", pauseReason: "corruption" }),
  };
}

export { isBinding as isHistoryBinding };
