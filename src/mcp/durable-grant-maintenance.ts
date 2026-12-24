// G6.7 durable-grant maintenance. See docs/design/SURFACE_g6-7-durable-grant-maintenance.md.

import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { isMaintenanceRegistration, maintenanceRegistrationPath } from "./activation.js";
import { createConsentAuthority } from "./consent-authority.js";
import { createExclusionPolicy, type ExclusionDenialCode } from "./exclusion-policy.js";
import {
  createHistoryBindingService,
  isCoverage,
  isWatermark,
  type HistoryCoverage,
  type HistoryUpdate,
  type HistoryWatermark,
} from "./history-binding.js";
import { createRecordRepositories } from "./record-repositories.js";
import { RecordGenerationConflictError, RecordQuarantinedError, createRecordStore, type RecordStore } from "./record-store.js";

export type DurableGrantErrorCode =
  | "NOT_REGISTERED" | "WRONG_MODE" | "QUARANTINED" | "BINDING_ABSENT" | "NO_GRANT" | "GRANT_MISMATCH"
  | "GRANT_REVOKED" | "GRANT_EXPIRED" | "STALE_EPOCH" | "CONTENDED" | "CONSENT_REVOKED"
  | "WORKSPACE_EXCLUDED" | "EXCLUSION_UNREADABLE";

export class DurableGrantError extends Error {
  constructor(readonly code: DurableGrantErrorCode, message: string) {
    super(message);
    this.name = "DurableGrantError";
  }
}

export interface GrantKey { readonly workspaceId: string; readonly historyBindingId: string }
export interface InstallGrantInput extends GrantKey {
  readonly grantId: string;
  readonly expiresAt: string;
  readonly revocationEpoch: number;
}
export interface RevokeGrantInput extends GrantKey { readonly grantId: string; readonly revocationEpoch: number }
/** `grantId`, when given, must name the recorded grant. */
export interface GrantUpdateInput extends GrantKey { readonly grantId?: string; readonly update: HistoryUpdate }

export type GrantStatus =
  | { readonly state: "none" }
  | { readonly state: "quarantined" }
  | {
    readonly state: "active" | "revoked" | "expired";
    readonly grantId: string;
    readonly expiresAt: string;
    readonly revocationEpoch: number;
  };

export type EnforceOutcome = "live" | "paused" | "no-grant" | "inapplicable";

export interface DurableGrantMaintenance {
  /** Host-issued: record a grant for a durable-grant binding, or renew it at a not lower epoch. */
  installGrant(input: InstallGrantInput): Promise<void>;
  /** Host-issued: revoke at an epoch, then pause the binding. */
  revokeGrant(input: RevokeGrantInput): Promise<void>;
  /** Update history between sessions while the grant is live; a lapsed grant pauses the binding. */
  update(input: GrantUpdateInput): Promise<void>;
  /** Maintenance tick: pause the binding if its grant has lapsed. */
  enforce(key: GrantKey): Promise<{ readonly outcome: EnforceOutcome }>;
  /** Read-only view of the grant; never writes or quarantines. */
  grant(key: GrantKey): Promise<GrantStatus>;
}

export interface DurableGrantHooks {
  /** Test seam: runs after each grant read and before it is validated and authorized. */
  readonly afterGrantRead?: () => Promise<void>;
  /** Test seam: runs after the authorizing write lands and before expiry is rechecked. */
  readonly afterAuthorizingWrite?: () => Promise<void>;
  /** Test seam: runs after a revocation is recorded and before the binding is paused. */
  readonly afterRevokeRecorded?: () => Promise<void>;
  /** Test seam: runs after a lapse is recorded on the grant and before the binding is paused. */
  readonly afterLapseRecorded?: () => Promise<void>;
}

export interface DurableGrantOptions {
  readonly root: string;
  readonly now: () => Date;
  readonly hooks?: DurableGrantHooks;
  /** Test seam: bounds the wait for store locks. */
  readonly lockWaitMs?: number;
}

interface GrantRecord {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly historyBindingId: string;
  readonly grantId: string;
  readonly state: "active" | "revoked";
  readonly expiresAt: string;
  readonly revocationEpoch: number;
  readonly sequence: number;
}

const RETRIES = 50;
const GRANT_ID = /^[a-z][a-z0-9_]{2,127}$/;
const KEYS = ["schemaVersion", "workspaceId", "historyBindingId", "grantId", "state", "expiresAt", "revocationEpoch", "sequence"];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isTyped(v: unknown, kind: IdKind): v is string {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
}
function isIso(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
}
function isEpoch(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
function isGrantRecord(v: unknown): v is GrantRecord {
  return isObject(v) && Object.keys(v).every((k) => KEYS.includes(k))
    && v["schemaVersion"] === 1 && isTyped(v["workspaceId"], "workspace") && isTyped(v["historyBindingId"], "historyBinding")
    && typeof v["grantId"] === "string" && GRANT_ID.test(v["grantId"])
    && (v["state"] === "active" || v["state"] === "revoked")
    && isIso(v["expiresAt"]) && isEpoch(v["revocationEpoch"])
    && typeof v["sequence"] === "number" && Number.isSafeInteger(v["sequence"]) && v["sequence"] >= 0;
}

function ownValue(input: unknown, field: string): unknown {
  return isObject(input) && Object.hasOwn(input, field) ? input[field] : undefined;
}
function parseKey(input: unknown): GrantKey {
  const workspaceId = ownValue(input, "workspaceId");
  const historyBindingId = ownValue(input, "historyBindingId");
  if (!isTyped(workspaceId, "workspace") || !isTyped(historyBindingId, "historyBinding")) {
    throw new Error("Invalid workspace or history binding ID");
  }
  return { workspaceId, historyBindingId };
}
function parseGrantId(input: unknown): string {
  const grantId = ownValue(input, "grantId");
  if (typeof grantId !== "string" || !GRANT_ID.test(grantId)) throw new Error("Invalid grant ID");
  return grantId;
}
function parseEpoch(input: unknown): number {
  const epoch = ownValue(input, "revocationEpoch");
  if (!isEpoch(epoch)) throw new Error("Invalid revocationEpoch: must be a non-negative safe integer");
  return epoch;
}

/**
 * Deep copy as plain data: null prototypes, own enumerable properties only, defined (never
 * assigned). `undefined` is kept so the validators see the key; they decide whether it is optional.
 */
function plainCopy(value: unknown, depth = 0): unknown {
  if (depth > 8) throw new Error("Value is nested too deeply");
  if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => plainCopy(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) throw new Error("Accessor properties are not accepted");
      Object.defineProperty(out, key, { value: plainCopy(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  throw new Error("Value is not plain data");
}
function onlyKeys(v: unknown, allowed: readonly string[]): boolean {
  return isObject(v) && Object.keys(v).every((k) => allowed.includes(k));
}
function pointOf(p: unknown): { commit?: string; observedAt?: string } | undefined {
  if (!isObject(p)) return undefined;
  return {
    ...(typeof p["commit"] === "string" ? { commit: p["commit"] } : {}),
    ...(typeof p["observedAt"] === "string" ? { observedAt: p["observedAt"] } : {}),
  };
}
/** Validate once and project into fresh named fields; unknown keys at any level are refused. */
function parseUpdate(input: unknown): HistoryUpdate {
  const change = ownValue(input, "update");
  let copy: unknown;
  try { copy = plainCopy(change); } catch { throw new Error("Invalid history update"); }
  if (!onlyKeys(copy, ["watermark", "coverage"]) || !isObject(copy)) throw new Error("Invalid history update");
  const w = copy["watermark"];
  const c = copy["coverage"];
  if (!isWatermark(w) || !isCoverage(c) || !onlyKeys(w, ["observedAt", "commit", "sequence"])
    || !onlyKeys(c, ["basis", "continuity", "from", "through"])
    || (c.from !== undefined && !onlyKeys(c.from, ["commit", "observedAt"]))
    || (c.through !== undefined && !onlyKeys(c.through, ["commit", "observedAt"]))) {
    throw new Error("Invalid history update");
  }
  const watermark: HistoryWatermark = {
    observedAt: w.observedAt,
    ...(w.commit === undefined ? {} : { commit: w.commit }),
    ...(w.sequence === undefined ? {} : { sequence: w.sequence }),
  };
  const from = pointOf(c.from);
  const through = pointOf(c.through);
  const coverage: HistoryCoverage = {
    basis: c.basis, continuity: c.continuity,
    ...(from === undefined ? {} : { from }),
    ...(through === undefined ? {} : { through }),
  };
  return { watermark, coverage };
}

const grantPath = (k: GrantKey): string => `workspaces/${k.workspaceId}/maintenance-grants/${k.historyBindingId}.json`;
const isExpired = (r: GrantRecord, now: () => Date): boolean => Date.parse(r.expiresAt) <= now().getTime();

function guardFor(k: GrantKey): (v: unknown) => v is GrantRecord {
  return (v: unknown): v is GrantRecord => isGrantRecord(v) && v.workspaceId === k.workspaceId && v.historyBindingId === k.historyBindingId;
}

/**
 * Serializes replacing a binding's grant with every pause that follows from its lapse or
 * revocation, so a late pause never lands on a binding whose grant was renewed meanwhile.
 * Not reentrant. Lock order: this lock, then any record lock.
 */
export function withGrantLock<T>(store: RecordStore, k: GrantKey, body: () => Promise<T>): Promise<T> {
  return store.withLock(`workspaces/${k.workspaceId}/maintenance-grant-locks/${k.historyBindingId}.json`, body);
}

/** Whether a live, active grant is recorded for the binding; the read never moves anything. */
export async function hasLiveGrant(store: RecordStore, k: GrantKey, now: () => Date): Promise<boolean> {
  const read = await store.read(grantPath(k), guardFor(k), { failClosedOnQuarantine: true, quarantine: false });
  return read.status === "ok" && read.data.state === "active" && !isExpired(read.data, now);
}

export function createDurableGrantMaintenance(options: DurableGrantOptions): DurableGrantMaintenance {
  const { now } = options;
  const store = createRecordStore({ root: options.root, lockWaitMs: options.lockWaitMs });
  const repos = createRecordRepositories(store);
  const consent = createConsentAuthority({ store, repos, now });
  const bindings = createHistoryBindingService(repos, now, consent.gate);
  const exclusions = createExclusionPolicy(repos);

  const quarantined = (what: string): DurableGrantError => new DurableGrantError("QUARANTINED", `${what} is quarantined`);
  const contended = (): DurableGrantError => new DurableGrantError("CONTENDED", "Grant record is too contended");

  async function requireNotExcluded(k: GrantKey): Promise<void> {
    const decision = await exclusions.decide({ workspaceId: k.workspaceId, historyBindingId: k.historyBindingId }, "background-maintenance");
    if (decision.allowed) return;
    const code: ExclusionDenialCode = decision.code;
    throw new DurableGrantError(
      code === "WORKSPACE_EXCLUDED" ? "WORKSPACE_EXCLUDED" : "EXCLUSION_UNREADABLE",
      code === "WORKSPACE_EXCLUDED" ? "Workspace is excluded; maintenance is fenced" : "Exclusion registry is unreadable; maintenance is fenced",
    );
  }

  const readGrant = (k: GrantKey) => store.read(grantPath(k), guardFor(k), { failClosedOnQuarantine: true });

  /** Registration mode, or a refusal; a quarantined registration fails closed. */
  async function registrationMode(k: GrantKey) {
    const reg = await store.read(maintenanceRegistrationPath(k.workspaceId, k.historyBindingId), isMaintenanceRegistration, { failClosedOnQuarantine: true });
    if (reg.status === "quarantined") throw quarantined("Maintenance registration");
    if (reg.status === "absent") return "absent" as const;
    if (reg.data.workspaceId !== k.workspaceId || reg.data.historyBindingId !== k.historyBindingId) {
      throw quarantined("Maintenance registration (identity mismatch)");
    }
    return reg.data.mode;
  }
  async function requireDurableGrant(k: GrantKey): Promise<void> {
    const mode = await registrationMode(k);
    if (mode === "absent") throw new DurableGrantError("NOT_REGISTERED", "No maintenance registration for this binding");
    if (mode !== "durable-grant") throw new DurableGrantError("WRONG_MODE", "Binding maintenance is not durable-grant");
  }

  /** Create (generation 0) or replace at a generation; returns the new generation, or undefined on a lost race. */
  async function put(k: GrantKey, record: GrantRecord, generation: number): Promise<number | undefined> {
    try {
      return (await store.write(grantPath(k), record, { expectedGeneration: generation, failClosedOnQuarantine: true })).generation;
    } catch (error: unknown) {
      if (error instanceof RecordGenerationConflictError) return undefined;
      if (error instanceof RecordQuarantinedError) throw quarantined("Grant record");
      throw error;
    }
  }

  /**
   * Pause for a lapsed grant, bound to the version observed: the record is advanced at that
   * generation first, so a renewal that landed since the read fails it and nothing is paused.
   * The grant lock keeps a renewal from landing between that write and the pause.
   */
  function pauseLapsed(k: GrantKey, held: GrantRecord, generation: number): Promise<boolean> {
    return withGrantLock(store, k, async () => {
      if ((await put(k, { ...held, sequence: held.sequence + 1 }, generation)) === undefined) return false;
      await options.hooks?.afterLapseRecorded?.();
      await bindings.pause(k, "authority-expired");
      return true;
    });
  }

  async function installGrant(input: InstallGrantInput): Promise<void> {
    const k = parseKey(input);
    const grantId = parseGrantId(input);
    const revocationEpoch = parseEpoch(input);
    const expiresAt = ownValue(input, "expiresAt");
    if (!isIso(expiresAt) || Date.parse(expiresAt) <= now().getTime()) throw new Error("Invalid expiresAt: must be a future ISO time");
    await requireNotExcluded(k);
    await requireDurableGrant(k);
    const queried = await bindings.query(k);
    if (queried.status === "quarantined") throw quarantined("History binding");
    if (queried.status === "absent") throw new DurableGrantError("BINDING_ABSENT", "History binding does not exist");
    await withGrantLock(store, k, () => recordGrant(k, { grantId, expiresAt, revocationEpoch }));
  }

  /** Call under the grant lock. Other writers (an authorizing update) still race it, so it stays a compare-and-set. */
  async function recordGrant(k: GrantKey, grant: { grantId: string; expiresAt: string; revocationEpoch: number }): Promise<void> {
    const { revocationEpoch } = grant;
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const current = await readGrant(k);
      if (current.status === "quarantined") throw quarantined("Grant record");
      const prior = current.status === "ok" ? current.data : undefined;
      if (prior !== undefined && (revocationEpoch < prior.revocationEpoch || (prior.state === "revoked" && revocationEpoch <= prior.revocationEpoch))) {
        throw new DurableGrantError("STALE_EPOCH", "Grant epoch is not newer than the recorded epoch");
      }
      const record: GrantRecord = {
        schemaVersion: 1, ...k, ...grant, state: "active",
        sequence: prior === undefined ? 0 : prior.sequence + 1,
      };
      if ((await put(k, record, current.status === "ok" ? current.generation : 0)) !== undefined) return;
    }
    throw contended();
  }

  async function revokeGrant(input: RevokeGrantInput): Promise<void> {
    const k = parseKey(input);
    const grantId = parseGrantId(input);
    const revocationEpoch = parseEpoch(input);
    // Taking the lock creates the workspace directory, so refuse an unknown binding first.
    if ((await readGrant(k)).status === "absent") throw new DurableGrantError("NO_GRANT", "No grant for this binding");
    await withGrantLock(store, k, () => recordRevocation(k, grantId, revocationEpoch));
  }

  /** Call under the grant lock: records the revocation, then pauses the binding. */
  async function recordRevocation(k: GrantKey, grantId: string, revocationEpoch: number): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      if (attempt >= RETRIES) throw contended();
      const current = await readGrant(k);
      if (current.status === "quarantined") throw quarantined("Grant record");
      if (current.status === "absent") throw new DurableGrantError("NO_GRANT", "No grant for this binding");
      if (current.data.grantId !== grantId) throw new DurableGrantError("GRANT_MISMATCH", "Another grant is recorded for this binding");
      if (revocationEpoch < current.data.revocationEpoch) throw new DurableGrantError("STALE_EPOCH", "Revocation epoch is lower than the recorded epoch");
      const next: GrantRecord = { ...current.data, state: "revoked", revocationEpoch, sequence: current.data.sequence + 1 };
      if ((await put(k, next, current.generation)) !== undefined) break;
    }
    await options.hooks?.afterRevokeRecorded?.();
    await bindings.pause(k, "authority-expired");
  }

  async function update(input: GrantUpdateInput): Promise<void> {
    const k = parseKey(input);
    const named = Object.hasOwn(input, "grantId") ? parseGrantId(input) : undefined;
    const payload = parseUpdate(input);
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      await requireNotExcluded(k);
      await requireDurableGrant(k);
      const current = await readGrant(k);
      await options.hooks?.afterGrantRead?.();
      if (current.status === "quarantined") throw quarantined("Grant record");
      if (current.status === "absent") throw new DurableGrantError("NO_GRANT", "No grant for this binding");
      const held = current.data;
      if (named !== undefined && named !== held.grantId) throw new DurableGrantError("GRANT_MISMATCH", "Another grant is recorded for this binding");
      if (held.state === "revoked" || isExpired(held, now)) {
        const revoked = held.state === "revoked";
        if (!(await pauseLapsed(k, held, current.generation))) continue;
        throw revoked
          ? new DurableGrantError("GRANT_REVOKED", "The grant is revoked; the binding is paused")
          : new DurableGrantError("GRANT_EXPIRED", "The grant has expired; the binding is paused");
      }
      const queried = await bindings.query(k);
      if (queried.status === "readable") {
        const { consentAuthorityRecordId, incarnationId, trackingScopeId } = queried.binding;
        if (!(await consent.gate(k.workspaceId, consentAuthorityRecordId, { incarnationId, trackingScopeId }))) {
          throw new DurableGrantError("CONSENT_REVOKED", "The binding's consent authority is not valid");
        }
      }
      // Authorize by compare-and-set: a revoke or renewal that landed since the read fails it.
      const written = await put(k, { ...held, sequence: held.sequence + 1 }, current.generation);
      if (written === undefined) continue;
      await options.hooks?.afterAuthorizingWrite?.();
      // Authorization is defined by this clock reading, taken after the write has landed.
      if (isExpired(held, now)) {
        await pauseLapsed(k, { ...held, sequence: held.sequence + 1 }, written);
        throw new DurableGrantError("GRANT_EXPIRED", "The grant expired before authorization landed");
      }
      await requireNotExcluded(k);
      await bindings.update(k, payload);
      return;
    }
    throw contended();
  }

  async function enforce(input: GrantKey): Promise<{ readonly outcome: EnforceOutcome }> {
    const k = parseKey(input);
    const mode = await registrationMode(k);
    if (mode !== "durable-grant") return { outcome: "inapplicable" };
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const current = await readGrant(k);
      if (current.status === "quarantined") throw quarantined("Grant record");
      if (current.status === "absent") return { outcome: "no-grant" };
      const held = current.data;
      if (held.state === "active" && !isExpired(held, now)) return { outcome: "live" };
      const queried = await bindings.query(k);
      if (queried.status === "readable" && queried.binding.lifecycle === "paused") return { outcome: "paused" };
      if (queried.status === "quarantined") throw quarantined("History binding");
      if (queried.status === "absent") return { outcome: "no-grant" };
      if (await pauseLapsed(k, held, current.generation)) return { outcome: "paused" };
    }
    throw contended();
  }

  async function grant(input: GrantKey): Promise<GrantStatus> {
    const k = parseKey(input);
    // Read-only inspection: nothing is locked, moved or written.
    const current = await store.read(grantPath(k), guardFor(k), { failClosedOnQuarantine: true, quarantine: false });
    if (current.status === "quarantined") return { state: "quarantined" };
    if (current.status === "absent") return { state: "none" };
    const { grantId, expiresAt, revocationEpoch, state } = current.data;
    return { state: state === "active" && isExpired(current.data, now) ? "expired" : state, grantId, expiresAt, revocationEpoch };
  }

  return { installGrant, revokeGrant, update, enforce, grant };
}
