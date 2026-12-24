// G6.6 session-bound maintenance. See docs/design/SURFACE_g6-6-session-bound-maintenance.md.

import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { isMaintenanceRegistration, maintenanceRegistrationPath } from "./activation.js";
import { createHistoryBindingService, isCoverage, isWatermark, type HistoryUpdate } from "./history-binding.js";
import { createExclusionPolicy, type ExclusionDenialCode } from "./exclusion-policy.js";
import { createConsentAuthority } from "./consent-authority.js";
import { createRecordRepositories } from "./record-repositories.js";
import { RecordGenerationConflictError, RecordQuarantinedError, createRecordStore } from "./record-store.js";

export type SessionMaintenanceErrorCode =
  | "NOT_REGISTERED" | "WRONG_MODE" | "QUARANTINED" | "BINDING_NOT_ACTIVE"
  | "NO_SESSION" | "SESSION_MISMATCH" | "SESSION_CLOSED" | "SESSION_EXPIRED" | "SESSION_HELD" | "CONTENDED" | "CONSENT_REVOKED"
  | "WORKSPACE_EXCLUDED" | "EXCLUSION_UNREADABLE";

export class SessionMaintenanceError extends Error {
  constructor(readonly code: SessionMaintenanceErrorCode, message: string) {
    super(message);
    this.name = "SessionMaintenanceError";
  }
}

export interface SessionKey { readonly workspaceId: string; readonly historyBindingId: string }
export interface OpenSessionInput extends SessionKey { readonly sessionId: string; readonly expiresAt: string }
export interface CloseSessionInput extends SessionKey { readonly sessionId: string }
export interface SessionUpdateInput extends SessionKey { readonly sessionId: string; readonly update: HistoryUpdate }

export type SessionStatus =
  | { readonly state: "none" }
  | { readonly state: "quarantined" }
  | { readonly state: "open" | "closed" | "expired"; readonly sessionId: string; readonly expiresAt: string };

export interface SessionMaintenance {
  openSession(input: OpenSessionInput): Promise<void>;
  closeSession(input: CloseSessionInput): Promise<void>;
  /** Update history only while the named session is the binding's open, unexpired session. */
  update(input: SessionUpdateInput): Promise<void>;
  session(key: SessionKey): Promise<SessionStatus>;
}

export interface SessionMaintenanceOptions {
  readonly root: string;
  readonly now: () => Date;
  /** Test seam: runs after each session read and before it is validated and authorized. */
  readonly hooks?: {
    readonly afterSessionRead?: () => Promise<void>;
    /** Test seam: runs after the authorizing write lands and before expiry is rechecked. */
    readonly afterAuthorizingWrite?: () => Promise<void>;
  };
}

interface SessionRecord {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly historyBindingId: string;
  readonly sessionId: string;
  readonly state: "open" | "closed";
  readonly authorizedAt: string;
  readonly expiresAt: string;
  readonly sequence: number;
}

const RETRIES = 50;
const SESSION_ID = /^[a-z][a-z0-9_]{2,127}$/;
const KEYS = ["schemaVersion", "workspaceId", "historyBindingId", "sessionId", "state", "authorizedAt", "expiresAt", "sequence"];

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
export function isSessionRecord(v: unknown): v is SessionRecord {
  return isObject(v) && Object.keys(v).every((k) => KEYS.includes(k))
    && v["schemaVersion"] === 1 && isTyped(v["workspaceId"], "workspace") && isTyped(v["historyBindingId"], "historyBinding")
    && typeof v["sessionId"] === "string" && SESSION_ID.test(v["sessionId"])
    && (v["state"] === "open" || v["state"] === "closed")
    && isIso(v["authorizedAt"]) && isIso(v["expiresAt"])
    && typeof v["sequence"] === "number" && Number.isSafeInteger(v["sequence"]) && v["sequence"] >= 0;
}

function ownString(input: unknown, field: string): unknown {
  return isObject(input) && Object.hasOwn(input, field) ? input[field] : undefined;
}
/** Own-property, well-formed identity and session fields; inherited or malformed values are refused. */
function parseKey(input: unknown): SessionKey {
  const workspaceId = ownString(input, "workspaceId");
  const historyBindingId = ownString(input, "historyBindingId");
  if (!isTyped(workspaceId, "workspace") || !isTyped(historyBindingId, "historyBinding")) {
    throw new Error("Invalid workspace or history binding ID");
  }
  return { workspaceId, historyBindingId };
}
function parseSessionId(input: unknown): string {
  const sessionId = ownString(input, "sessionId");
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) throw new Error("Invalid session ID");
  return sessionId;
}

export function createSessionMaintenance(options: SessionMaintenanceOptions): SessionMaintenance {
  const { now } = options;
  const store = createRecordStore({ root: options.root });
  const repos = createRecordRepositories(store);
  const consent = createConsentAuthority({ store, repos, now });
  const bindings = createHistoryBindingService(repos, now, consent.gate);
  const exclusions = createExclusionPolicy(repos);

  /** G8.1 fence: maintenance never runs for an excluded workspace, nor when exclusion cannot be read. */
  async function requireNotExcluded(k: SessionKey): Promise<void> {
    const decision = await exclusions.decide({ workspaceId: k.workspaceId, historyBindingId: k.historyBindingId }, "background-maintenance");
    if (decision.allowed) return;
    const code: ExclusionDenialCode = decision.code;
    throw new SessionMaintenanceError(
      code === "WORKSPACE_EXCLUDED" ? "WORKSPACE_EXCLUDED" : "EXCLUSION_UNREADABLE",
      code === "WORKSPACE_EXCLUDED" ? "Workspace is excluded; maintenance is fenced" : "Exclusion registry is unreadable; maintenance is fenced",
    );
  }

  const sessionPath = (k: SessionKey): string =>
    `workspaces/${k.workspaceId}/maintenance-sessions/${k.historyBindingId}.json`;
  const quarantined = (what: string): SessionMaintenanceError =>
    new SessionMaintenanceError("QUARANTINED", `${what} is quarantined`);

  async function readSession(k: SessionKey) {
    const guard = (v: unknown): v is SessionRecord =>
      isSessionRecord(v) && v.workspaceId === k.workspaceId && v.historyBindingId === k.historyBindingId;
    return store.read(sessionPath(k), guard, { failClosedOnQuarantine: true });
  }

  async function requireSessionBound(k: SessionKey): Promise<void> {
    const reg = await store.read(maintenanceRegistrationPath(k.workspaceId, k.historyBindingId), isMaintenanceRegistration, { failClosedOnQuarantine: true });
    if (reg.status === "quarantined") throw quarantined("Maintenance registration");
    if (reg.status === "absent") throw new SessionMaintenanceError("NOT_REGISTERED", "No maintenance registration for this binding");
    if (reg.data.workspaceId !== k.workspaceId || reg.data.historyBindingId !== k.historyBindingId) {
      throw quarantined("Maintenance registration (identity mismatch)");
    }
    if (reg.data.mode !== "session-bound") {
      throw new SessionMaintenanceError("WRONG_MODE", "Binding maintenance is not session-bound");
    }
  }

  const expiredAt = (r: SessionRecord): boolean => Date.parse(r.expiresAt) <= now().getTime();

  /** Create (generation 0) or replace (expected generation); a conflict is reported as false. */
  async function put(k: SessionKey, record: SessionRecord, generation: number): Promise<boolean> {
    try {
      await store.write(sessionPath(k), record, { expectedGeneration: generation, failClosedOnQuarantine: true });
      return true;
    } catch (error: unknown) {
      if (error instanceof RecordGenerationConflictError) return false;
      if (error instanceof RecordQuarantinedError) throw quarantined("Session record");
      throw error;
    }
  }

  async function openSession(input: OpenSessionInput): Promise<void> {
    const k = parseKey(input);
    const sessionId = parseSessionId(input);
    const expiresAt = ownString(input, "expiresAt");
    if (!isIso(expiresAt) || Date.parse(expiresAt) <= now().getTime()) throw new Error("Invalid expiresAt: must be a future ISO time");
    await requireNotExcluded(k);
    await requireSessionBound(k);
    const queried = await bindings.query(k);
    if (queried.status === "quarantined") throw quarantined("History binding");
    if (queried.status !== "readable" || queried.frozen || queried.binding.lifecycle !== "active") {
      throw new SessionMaintenanceError("BINDING_NOT_ACTIVE", "History binding is not active and readable");
    }
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const current = await readSession(k);
      if (current.status === "quarantined") throw quarantined("Session record");
      const prior = current.status === "ok" ? current.data : undefined;
      const live = prior?.state === "open" && !expiredAt(prior);
      if (live && prior.sessionId !== sessionId) {
        throw new SessionMaintenanceError("SESSION_HELD", "Another session holds this binding");
      }
      const record: SessionRecord = {
        schemaVersion: 1, ...k, sessionId, state: "open",
        authorizedAt: live ? prior.authorizedAt : now().toISOString(),
        expiresAt, sequence: prior === undefined ? 0 : prior.sequence + 1,
      };
      if (await put(k, record, current.status === "ok" ? current.generation : 0)) return;
    }
    throw new SessionMaintenanceError("CONTENDED", "Session record is too contended");
  }

  async function closeSession(input: CloseSessionInput): Promise<void> {
    const k = parseKey(input);
    const sessionId = parseSessionId(input);
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const current = await readSession(k);
      if (current.status === "quarantined") throw quarantined("Session record");
      if (current.status === "absent") throw new SessionMaintenanceError("NO_SESSION", "No session for this binding");
      if (current.data.sessionId !== sessionId) throw new SessionMaintenanceError("SESSION_MISMATCH", "Another session holds this binding");
      if (current.data.state === "closed") return;
      if (await put(k, { ...current.data, state: "closed", sequence: current.data.sequence + 1 }, current.generation)) return;
    }
    throw new SessionMaintenanceError("CONTENDED", "Session record is too contended");
  }

  async function update(input: SessionUpdateInput): Promise<void> {
    const k = parseKey(input);
    const sessionId = parseSessionId(input);
    const change = ownString(input, "update");
    // Detach the payload as plain data so a caller cannot change it during later awaits.
    let snapshot: unknown;
    try { snapshot = isObject(change) ? structuredClone({ watermark: change["watermark"], coverage: change["coverage"] }) : undefined; } catch { snapshot = undefined; }
    if (!isObject(snapshot) || !isWatermark(snapshot["watermark"]) || !isCoverage(snapshot["coverage"])) {
      throw new Error("Invalid history update");
    }
    const payload: HistoryUpdate = { watermark: snapshot["watermark"], coverage: snapshot["coverage"] };
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      await requireNotExcluded(k);
      await requireSessionBound(k);
      const current = await readSession(k);
      await options.hooks?.afterSessionRead?.();
      if (current.status === "quarantined") throw quarantined("Session record");
      if (current.status === "absent") throw new SessionMaintenanceError("NO_SESSION", "No session for this binding");
      const held = current.data;
      if (held.sessionId !== sessionId) throw new SessionMaintenanceError("SESSION_MISMATCH", "Another session holds this binding");
      if (held.state === "closed") throw new SessionMaintenanceError("SESSION_CLOSED", "The session is closed");
      if (expiredAt(held)) throw new SessionMaintenanceError("SESSION_EXPIRED", "The session has expired");
      // An interrupted revoke leaves the binding active: refuse while its authority does not verify.
      // Other states are left to the binding service, which refuses them.
      const queried = await bindings.query(k);
      if (queried.status === "readable") {
        const { consentAuthorityRecordId, incarnationId, trackingScopeId } = queried.binding;
        if (!(await consent.gate(k.workspaceId, consentAuthorityRecordId, { incarnationId, trackingScopeId }))) {
          throw new SessionMaintenanceError("CONSENT_REVOKED", "The binding's consent authority is not valid");
        }
      }
      // Authorize by compare-and-set: a close or renewal that landed since the read fails it.
      if (await put(k, { ...held, sequence: held.sequence + 1 }, current.generation)) {
        await options.hooks?.afterAuthorizingWrite?.();
        // Authorization is defined by this clock reading, taken after the write has landed.
        if (expiredAt(held)) throw new SessionMaintenanceError("SESSION_EXPIRED", "The session expired before authorization landed");
        // An exclude can land during the awaits above: re-check before history changes.
        await requireNotExcluded(k);
        await bindings.update(k, payload);
        return;
      }
    }
    throw new SessionMaintenanceError("CONTENDED", "Session record is too contended");
  }

  async function session(input: SessionKey): Promise<SessionStatus> {
    const k = parseKey(input);
    const current = await readSession(k);
    if (current.status === "quarantined") return { state: "quarantined" };
    if (current.status === "absent") return { state: "none" };
    const { sessionId, expiresAt, state } = current.data;
    return { state: state === "open" && expiredAt(current.data) ? "expired" : state, sessionId, expiresAt };
  }

  return { openSession, closeSession, update, session };
}
