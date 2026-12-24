// G6.5 transactional activation. See docs/design/SURFACE_g6-5-transactional-activation.md.

import { isDeepStrictEqual } from "node:util";
import type { OperationPlan } from "../contracts/operation-plan.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { createConsentAuthority } from "./consent-authority.js";
import {
  createHistoryBindingService,
  isHistoryBinding as isBinding,
  type HistoryBindingInput,
  type HistoryQueryResult,
} from "./history-binding.js";
import { hasLiveGrant, withGrantLock } from "./durable-grant-record.js";
import { createMutationJournal, type JournalRecord, type MutationJournal, type ProbeOutcome } from "./mutation-journal.js";
import { createProviderStoreService } from "./provider-store.js";
import { createRecordRepositories, type JsonObject } from "./record-repositories.js";
import { RecordGenerationConflictError, createRecordStore } from "./record-store.js";

export type MaintenanceMode = "session-bound" | "durable-grant";

export interface ActivationInput {
  readonly idempotencyKey: string;
  readonly plan: OperationPlan;
  readonly binding: HistoryBindingInput;
  readonly maintenanceMode: MaintenanceMode;
}

export type ActivationResult = Awaited<ReturnType<MutationJournal["execute"]>>;

export interface ActivationStatus {
  readonly binding: HistoryQueryResult;
  readonly maintenance: "registered" | "absent" | "quarantined";
  /** True only while a registered maintenance has an active, readable binding. */
  readonly maintaining: boolean;
}

export interface ActivationService {
  activate(input: ActivationInput): Promise<ActivationResult>;
  reconcile(): Promise<Awaited<ReturnType<MutationJournal["reconcile"]>>>;
  status(key: { readonly workspaceId: string; readonly historyBindingId: string }): Promise<ActivationStatus>;
}

export function maintenanceRegistrationPath(workspaceId: string, historyBindingId: string): string {
  return `workspaces/${workspaceId}/maintenance/${historyBindingId}.json`;
}

/** Subject of a resume operation; the shared probe recognizes it by `operation`. */
export interface ResumeSubject {
  readonly operation: "resume";
  readonly historyBindingId: string;
}

export function activationFenceResource(workspaceId: string, historyBindingId: string): string {
  return `history-binding/${workspaceId}/${historyBindingId}`;
}

const RETRIES = 50;
const MODES: readonly string[] = ["session-bound", "durable-grant"];
const MAINTENANCE_KEYS = ["schemaVersion", "workspaceId", "historyBindingId", "mode", "registeredAt"];

export interface MaintenanceRegistration extends JsonObject {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly historyBindingId: string;
  readonly mode: MaintenanceMode;
  readonly registeredAt: string;
}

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
export function isMaintenanceRegistration(v: unknown): v is MaintenanceRegistration {
  return isObject(v) && Object.keys(v).every((k) => MAINTENANCE_KEYS.includes(k))
    && v["schemaVersion"] === 1 && isTyped(v["workspaceId"], "workspace") && isTyped(v["historyBindingId"], "historyBinding")
    && typeof v["mode"] === "string" && MODES.includes(v["mode"]) && isIso(v["registeredAt"]);
}

/** Binding fields no later update changes; a probe matches an existing binding on these. */
const MUTABLE_BINDING_FIELDS: readonly string[] = ["watermark", "coverage", "authorityExpiresAt", "consentAuditReceiptId"];

function withoutFields(record: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));
}

function planSubject(binding: HistoryBindingInput): Record<string, unknown> {
  const plain = JSON.parse(JSON.stringify(binding)) as Record<string, unknown>;
  return withoutFields(plain, MUTABLE_BINDING_FIELDS);
}

function parseResource(resource: string): { readonly workspaceId: string; readonly historyBindingId: string } {
  const [prefix, workspaceId, historyBindingId, ...rest] = resource.split("/");
  if (prefix !== "history-binding" || rest.length > 0 || !isTyped(workspaceId, "workspace") || !isTyped(historyBindingId, "historyBinding")) {
    throw new Error("Malformed activation fence resource");
  }
  return { workspaceId, historyBindingId };
}

export function createActivationService(options: {
  readonly root: string;
  readonly now: () => Date;
  /** Test seam: bounds the wait for store locks. */
  readonly lockWaitMs?: number;
}): ActivationService {
  const { now } = options;
  const store = createRecordStore({ root: options.root, lockWaitMs: options.lockWaitMs });
  const repos = createRecordRepositories(store);
  const consent = createConsentAuthority({ store, repos, now });
  const bindings = createHistoryBindingService(repos, now, consent.gate);
  const providers = createProviderStoreService({ root: options.root });

  const bindingPath = (workspaceId: string, historyBindingId: string): string =>
    `workspaces/${workspaceId}/history-bindings/${historyBindingId}.json`;
  const maintenancePath = maintenanceRegistrationPath;

  /** Binding record read that never treats a quarantined record as absent. */
  function readBinding(workspaceId: string, historyBindingId: string) {
    return store.read(bindingPath(workspaceId, historyBindingId), isObject, { failClosedOnQuarantine: true });
  }

  /** Generation of the binding record (0 when absent); a quarantined record is an error, never zero. */
  async function fenceGeneration(workspaceId: string, historyBindingId: string): Promise<number> {
    const read = await readBinding(workspaceId, historyBindingId);
    if (read.status === "quarantined") throw new Error(`History binding is quarantined: ${read.reason}`);
    return read.status === "ok" ? read.generation : 0;
  }

  const journal = createMutationJournal({
    store,
    now,
    fenceReader: (resource) => {
      const { workspaceId, historyBindingId } = parseResource(resource);
      return fenceGeneration(workspaceId, historyBindingId);
    },
  });

  async function register(workspaceId: string, historyBindingId: string, mode: MaintenanceMode): Promise<void> {
    const key = { workspaceId, historyBindingId };
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const current = await store.read(maintenancePath(workspaceId, historyBindingId), isMaintenanceRegistration, { failClosedOnQuarantine: true });
      if (current.status === "quarantined") throw new Error(`Maintenance registration is quarantined: ${current.reason}`);
      if (current.status === "ok") {
        if (current.data.mode !== mode) throw new Error("A different maintenance registration already exists");
        return;
      }
      const record: MaintenanceRegistration = {
        schemaVersion: 1, workspaceId, historyBindingId, mode, registeredAt: now().toISOString(),
      };
      try {
        await repos.maintenanceRegistrations.create(key, record);
        return;
      } catch (error: unknown) {
        if (!(error instanceof RecordGenerationConflictError)) throw error;
      }
    }
    throw new Error("Maintenance registration is too contended");
  }

  async function activate(input: ActivationInput): Promise<ActivationResult> {
    const b = input.binding;
    if (!MODES.includes(input.maintenanceMode as string)) throw new Error("Unknown maintenance mode");
    if (input.plan.workspaceId !== b.workspaceId) throw new Error("Plan does not belong to the binding's workspace");
    const result = {
      workspaceId: b.workspaceId,
      historyBindingId: b.historyBindingId,
      historyStoreId: b.historyStoreId,
    };
    return journal.execute({
      idempotencyKey: input.idempotencyKey,
      plan: input.plan,
      fence: {
        resource: activationFenceResource(b.workspaceId, b.historyBindingId),
        generation: await fenceGeneration(b.workspaceId, b.historyBindingId),
      },
      subject: planSubject(b),
      apply: async () => {
        // The binding is the commit point: everything it depends on exists first.
        await providers.initialize({
          workspaceId: b.workspaceId,
          historyBindingId: b.historyBindingId,
          historyStoreId: b.historyStoreId,
          provider: b.provider,
        });
        await consent.grant({
          consentAuthorityRecordId: b.consentAuthorityRecordId,
          workspaceId: b.workspaceId,
          incarnationId: b.incarnationId,
          trackingScopeId: b.trackingScopeId,
        });
        await register(b.workspaceId, b.historyBindingId, input.maintenanceMode);
        await bindings.activate(b);
        return result;
      },
    });
  }

  /**
   * The checks a live resume makes and a crashed one may not have reached: false, with the binding
   * paused again, once its registration is not intact or its durable grant lapsed. A record that
   * cannot be read pauses it and throws. Call under the grant lock.
   */
  async function keepsResumed(key: { readonly workspaceId: string; readonly historyBindingId: string }): Promise<boolean> {
    let keeps = false;
    try {
      const m = await store.read(maintenancePath(key.workspaceId, key.historyBindingId), isMaintenanceRegistration, { failClosedOnQuarantine: true });
      keeps = m.status === "ok" && m.data.workspaceId === key.workspaceId && m.data.historyBindingId === key.historyBindingId
        && (m.data.mode !== "durable-grant" || await hasLiveGrant(store, key, now));
    } finally {
      if (!keeps) await bindings.pause(key, "authority-expired");
    }
    return keeps;
  }

  /**
   * Settles a resume under the grant lock its live run holds. A process that died holding it
   * leaves it fresh until it goes stale; the operation then stays pending for a later reconcile.
   */
  async function settleExclusively(record: JournalRecord, settle: () => Promise<void>): Promise<void> {
    if (!isObject(record.subject) || record.subject["operation"] !== "resume") return settle();
    let key: ReturnType<typeof parseResource>;
    try {
      key = parseResource(record.fence.resource);
    } catch {
      return settle(); // no lock to take; the probe quarantines a malformed resource
    }
    return withGrantLock(store, key, settle);
  }

  async function probe(record: { readonly fence: { readonly resource: string }; readonly subject?: unknown }): Promise<ProbeOutcome> {
    const { workspaceId, historyBindingId } = parseResource(record.fence.resource);
    const read = await readBinding(workspaceId, historyBindingId);
    if (read.status === "quarantined") return { outcome: "indeterminate" };
    if (read.status === "absent") {
      // A resume presupposes an existing binding; its absence proves nothing.
      return isObject(record.subject) && record.subject["operation"] === "resume"
        ? { outcome: "indeterminate" } : { outcome: "not-applied" };
    }
    const storeId = read.data["historyStoreId"];
    if (typeof storeId !== "string") return { outcome: "indeterminate" };
    // Without the operation's own binding there is nothing to match: never guess.
    if (!isObject(record.subject)) return { outcome: "indeterminate" };
    if (record.subject["operation"] === "resume") {
      // A resume's own effect is the binding turning active; still paused means it never landed.
      if (record.subject["historyBindingId"] !== historyBindingId || !isBinding(read.data)) return { outcome: "indeterminate" };
      if (read.data.availability !== "readable") return { outcome: "indeterminate" };
      if (read.data.lifecycle !== "active") return { outcome: "not-applied" };
      return (await keepsResumed({ workspaceId, historyBindingId }))
        ? { outcome: "applied", result: { workspaceId, historyBindingId } }
        : { outcome: "not-applied" };
    }
    const existing = withoutFields(read.data, [...MUTABLE_BINDING_FIELDS, "schemaVersion", "lifecycle", "availability", "pauseReason"]);
    // A binding that is not this operation's plan belongs to a rival: this one lost.
    if (!isDeepStrictEqual(existing, record.subject)) return { outcome: "not-applied" };
    return { outcome: "applied", result: { workspaceId, historyBindingId, historyStoreId: storeId } };
  }

  async function status(key: { readonly workspaceId: string; readonly historyBindingId: string }): Promise<ActivationStatus> {
    const queried = await bindings.query(key);
    const binding: HistoryQueryResult = queried.status === "absent"
      && (await store.findQuarantine(bindingPath(key.workspaceId, key.historyBindingId))) !== undefined
      ? { status: "quarantined", quarantinePath: bindingPath(key.workspaceId, key.historyBindingId), reason: "binding record was quarantined" }
      : queried;
    const m = await store.read(maintenancePath(key.workspaceId, key.historyBindingId), isMaintenanceRegistration, { failClosedOnQuarantine: true });
    const maintenance = m.status === "ok" ? "registered" : m.status;
    const maintaining = maintenance === "registered" && binding.status === "readable" && !binding.frozen
      && binding.binding.lifecycle === "active";
    return { binding, maintenance, maintaining };
  }

  return { activate, reconcile: () => journal.reconcile(probe, {
    owns: (resource) => resource.startsWith("history-binding/"),
    exclusive: settleExclusively,
  }), status };
}
