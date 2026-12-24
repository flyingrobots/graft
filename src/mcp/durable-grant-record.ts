// The grant record of G6.7 durable-grant maintenance, shared by the services that must respect it.
// See docs/design/SURFACE_g6-7-durable-grant-maintenance.md.

import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import type { RecordStore } from "./record-store.js";

export interface GrantKey { readonly workspaceId: string; readonly historyBindingId: string }
export interface GrantRecord {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly historyBindingId: string;
  readonly grantId: string;
  readonly state: "active" | "revoked";
  readonly expiresAt: string;
  readonly revocationEpoch: number;
  readonly sequence: number;
}

export const GRANT_ID = /^[a-z][a-z0-9_]{2,127}$/;
const KEYS = ["schemaVersion", "workspaceId", "historyBindingId", "grantId", "state", "expiresAt", "revocationEpoch", "sequence"];

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
export function isTyped(v: unknown, kind: IdKind): v is string {
  if (typeof v !== "string") return false;
  try { decodeTypedId(v, kind); return true; } catch { return false; }
}
export function isIso(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
}
export function isEpoch(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
export function isGrantRecord(v: unknown): v is GrantRecord {
  return isObject(v) && Object.keys(v).every((k) => KEYS.includes(k))
    && v["schemaVersion"] === 1 && isTyped(v["workspaceId"], "workspace") && isTyped(v["historyBindingId"], "historyBinding")
    && typeof v["grantId"] === "string" && GRANT_ID.test(v["grantId"])
    && (v["state"] === "active" || v["state"] === "revoked")
    && isIso(v["expiresAt"]) && isEpoch(v["revocationEpoch"])
    && typeof v["sequence"] === "number" && Number.isSafeInteger(v["sequence"]) && v["sequence"] >= 0;
}

export const grantPath = (k: GrantKey): string => `workspaces/${k.workspaceId}/maintenance-grants/${k.historyBindingId}.json`;
export const isExpired = (r: GrantRecord, now: () => Date): boolean => Date.parse(r.expiresAt) <= now().getTime();

export function guardFor(k: GrantKey): (v: unknown) => v is GrantRecord {
  return (v: unknown): v is GrantRecord => isGrantRecord(v) && v.workspaceId === k.workspaceId && v.historyBindingId === k.historyBindingId;
}

/**
 * Serializes replacing a binding's grant with every pause that follows from its lapse or
 * revocation, so a late pause never lands on a binding whose grant was renewed meanwhile.
 * Not reentrant. Lock order: the posture lock (install only), this lock, then any record lock.
 */
export function withGrantLock<T>(store: RecordStore, k: GrantKey, body: () => Promise<T>): Promise<T> {
  return store.withLock(`workspaces/${k.workspaceId}/maintenance-grant-locks/${k.historyBindingId}.json`, body);
}

/** Whether a live, active grant is recorded for the binding; the read never moves anything. */
export async function hasLiveGrant(store: RecordStore, k: GrantKey, now: () => Date): Promise<boolean> {
  const read = await store.read(grantPath(k), guardFor(k), { failClosedOnQuarantine: true, quarantine: false });
  return read.status === "ok" && read.data.state === "active" && !isExpired(read.data, now);
}

/**
 * A grant's standing for forget; the read never moves anything. An expired grant is not revoked:
 * its epoch could still be renewed, so only a recorded revocation ends it.
 */
export async function grantStanding(store: RecordStore, k: GrantKey): Promise<"none" | "revoked" | "not-revoked" | "unreadable"> {
  try {
    const read = await store.read(grantPath(k), guardFor(k), { failClosedOnQuarantine: true, quarantine: false });
    if (read.status === "absent") return "none";
    if (read.status === "quarantined") return "unreadable";
    return read.data.state === "revoked" ? "revoked" : "not-revoked";
  } catch (error: unknown) {
    if (error instanceof Error) return "unreadable";
    throw error;
  }
}
