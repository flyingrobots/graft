// G6.5 transactional activation. See docs/design/SURFACE_g6-5-transactional-activation.md.

import type { OperationPlan } from "../contracts/operation-plan.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import { createConsentAuthority } from "./consent-authority.js";
import {
  createHistoryBindingService,
  type HistoryBindingInput,
  type HistoryQueryResult,
} from "./history-binding.js";
import { createMutationJournal, type MutationJournal, type ProbeOutcome } from "./mutation-journal.js";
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

export function activationFenceResource(workspaceId: string, historyBindingId: string): string {
  return `history-binding/${workspaceId}/${historyBindingId}`;
}

const RETRIES = 50;
const MODES: readonly string[] = ["session-bound", "durable-grant"];
const MAINTENANCE_KEYS = ["schemaVersion", "workspaceId", "historyBindingId", "mode", "registeredAt"];

interface MaintenanceRegistration extends JsonObject {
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
function isRegistration(v: unknown): v is MaintenanceRegistration {
  return isObject(v) && Object.keys(v).every((k) => MAINTENANCE_KEYS.includes(k))
    && v["schemaVersion"] === 1 && isTyped(v["workspaceId"], "workspace") && isTyped(v["historyBindingId"], "historyBinding")
    && typeof v["mode"] === "string" && MODES.includes(v["mode"]) && isIso(v["registeredAt"]);
}

function parseResource(resource: string): { readonly workspaceId: string; readonly historyBindingId: string } {
  const [prefix, workspaceId, historyBindingId, ...rest] = resource.split("/");
  if (prefix !== "history-binding" || rest.length > 0 || !isTyped(workspaceId, "workspace") || !isTyped(historyBindingId, "historyBinding")) {
    throw new Error("Malformed activation fence resource");
  }
  return { workspaceId, historyBindingId };
}

export function createActivationService(options: { readonly root: string; readonly now: () => Date }): ActivationService {
  const { now } = options;
  const store = createRecordStore({ root: options.root });
  const repos = createRecordRepositories(store);
  const consent = createConsentAuthority({ store, repos, now });
  const bindings = createHistoryBindingService(repos, now, consent.gate);
  const providers = createProviderStoreService({ root: options.root });

  const bindingPath = (workspaceId: string, historyBindingId: string): string =>
    `workspaces/${workspaceId}/history-bindings/${historyBindingId}.json`;
  const maintenancePath = (workspaceId: string, historyBindingId: string): string =>
    `workspaces/${workspaceId}/maintenance/${historyBindingId}.json`;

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
      const current = await store.read(maintenancePath(workspaceId, historyBindingId), isRegistration, { failClosedOnQuarantine: true });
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

  async function probe(record: { readonly fence: { readonly resource: string } }): Promise<ProbeOutcome> {
    const { workspaceId, historyBindingId } = parseResource(record.fence.resource);
    const read = await readBinding(workspaceId, historyBindingId);
    if (read.status === "quarantined") return { outcome: "indeterminate" };
    if (read.status === "absent") return { outcome: "not-applied" };
    const storeId = read.data["historyStoreId"];
    if (typeof storeId !== "string") return { outcome: "indeterminate" };
    return { outcome: "applied", result: { workspaceId, historyBindingId, historyStoreId: storeId } };
  }

  async function status(key: { readonly workspaceId: string; readonly historyBindingId: string }): Promise<ActivationStatus> {
    const queried = await bindings.query(key);
    const binding: HistoryQueryResult = queried.status === "absent"
      && (await store.findQuarantine(bindingPath(key.workspaceId, key.historyBindingId))) !== undefined
      ? { status: "quarantined", quarantinePath: bindingPath(key.workspaceId, key.historyBindingId), reason: "binding record was quarantined" }
      : queried;
    const m = await store.read(maintenancePath(key.workspaceId, key.historyBindingId), isRegistration, { failClosedOnQuarantine: true });
    const maintenance = m.status === "ok" ? "registered" : m.status;
    const maintaining = maintenance === "registered" && binding.status === "readable" && !binding.frozen
      && binding.binding.lifecycle === "active";
    return { binding, maintenance, maintaining };
  }

  return { activate, reconcile: () => journal.reconcile(probe), status };
}
