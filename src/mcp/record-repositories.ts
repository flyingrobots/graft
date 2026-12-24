import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import type { LockHold, RecordReadResult, RecordStore } from "./record-store.js";
import { RecordGenerationConflictError, RecordQuarantinedError } from "./record-store.js";

const FREE_ID = /^[a-z][a-z0-9_]{2,127}$/;

export type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typedId(kind: IdKind, id: string): string {
  decodeTypedId(id, kind);
  return id;
}

function freeId(label: string, id: string): string {
  if (typeof id !== "string" || !FREE_ID.test(id)) {
    throw new Error(`Refusing malformed ${label} ID`);
  }
  return id;
}

export interface KeyedRepository<K, D extends JsonObject> {
  get(key: K): Promise<RecordReadResult<D>>;
  create(key: K, data: D): Promise<{ readonly generation: number }>;
}

export interface MutableRepository<K, D extends JsonObject> extends KeyedRepository<K, D> {
  update(key: K, data: D, expectedGeneration: number): Promise<{ readonly generation: number }>;
}

interface Spec<K> {
  readonly path: (key: K) => string;
  /** Identity fields the record must carry, equal to the path's IDs. */
  readonly identity: (key: K) => Readonly<Record<string, string>>;
  /** Refuse to create over an ID whose record was quarantined (it may hold a revocation). */
  readonly failClosedCreate?: boolean;
  /** A missing record with a quarantine sibling reads as quarantined, never absent. */
  readonly failClosedRead?: boolean;
}

function build<K, D extends JsonObject>(store: RecordStore, spec: Spec<K>): MutableRepository<K, D> {
  const guardFor = (key: K) => (value: unknown): value is D => {
    if (!isObject(value)) return false;
    return Object.entries(spec.identity(key)).every(([field, id]) => value[field] === id);
  };
  const assertIdentity = (key: K, data: D): void => {
    if (!guardFor(key)(data)) throw new Error("Record identity does not match its key");
  };
  return {
    get: async (key) => store.read(spec.path(key), guardFor(key), { failClosedOnQuarantine: spec.failClosedRead === true }),
    async create(key, data) {
      const rel = spec.path(key);
      assertIdentity(key, data);
      return store.write(rel, data, { expectedGeneration: 0, failClosedOnQuarantine: spec.failClosedCreate === true });
    },
    async update(key, data, expectedGeneration) {
      const rel = spec.path(key);
      assertIdentity(key, data);
      return store.write(rel, data, { expectedGeneration });
    },
  };
}

export interface ViewKey { readonly workspaceId: string; readonly viewId: string }
export interface HistoryBindingKey { readonly workspaceId: string; readonly historyBindingId: string }
export interface HistoryStoreKey { readonly historyStoreId: string }
export interface ObservationKey { readonly workspaceId: string; readonly observationId: string }
export interface ConsentAuthorityKey { readonly workspaceId: string; readonly consentAuthorityRecordId: string }
export interface MaintenanceKey { readonly workspaceId: string; readonly historyBindingId: string }
export interface OperationKey { readonly operationId: string }
export interface ReceiptKey { readonly receiptId: string }

export interface ExclusionRegistry extends JsonObject {
  readonly excludedWorkspaceIds: readonly string[];
}

export interface ExclusionChangeOptions {
  readonly expectedGeneration?: number;
}

export interface RecordRepositories {
  readonly views: MutableRepository<ViewKey, JsonObject>;
  readonly historyBindings: MutableRepository<HistoryBindingKey, JsonObject>;
  /** Move a binding record that parses but breaks the binding model aside (no-op when absent). */
  quarantineHistoryBinding(key: HistoryBindingKey, reason: string): Promise<RecordReadResult<never>>;
  /**
   * History binding IDs recorded for a workspace, from the directory listing (sorted).
   * `quarantined` lists IDs whose record was moved aside as untrusted.
   */
  historyBindingIds(workspaceId: string): Promise<{ readonly ids: readonly string[]; readonly quarantined: readonly string[] }>;
  /** Global one-owner claims on physical history stores, keyed by store ID alone. */
  readonly historyStoreClaims: MutableRepository<HistoryStoreKey, JsonObject>;
  /** Run `body` holding the store's lifecycle lock. Not reentrant. */
  withHistoryStoreLock<R>(key: HistoryStoreKey, body: (hold: LockHold) => Promise<R>): Promise<R>;
  /** Maintenance registrations (G6.5), one per history binding; inert unless the binding is active. */
  readonly maintenanceRegistrations: MutableRepository<MaintenanceKey, JsonObject>;
  readonly observations: MutableRepository<ObservationKey, JsonObject>;
  readonly operations: MutableRepository<OperationKey, JsonObject>;
  /** Binding-authoritative consent, separate from the append-only audit receipts. */
  readonly consentAuthorities: MutableRepository<ConsentAuthorityKey, JsonObject>;
  /** Append-only consent receipts: create and get only. */
  readonly receipts: KeyedRepository<ReceiptKey, JsonObject>;
  readonly exclusions: {
    /** With `quarantine: false` the read never moves an invalid registry aside. */
    get(options?: { readonly quarantine?: boolean }): Promise<RecordReadResult<ExclusionRegistry>>;
    /**
     * With `expectedGeneration` the change is one compare-and-set against that registry
     * generation and throws `RecordGenerationConflictError` instead of retrying.
     */
    exclude(workspaceId: string, options?: ExclusionChangeOptions): Promise<void>;
    include(workspaceId: string, options?: ExclusionChangeOptions): Promise<void>;
  };
}

/** The exclusion registry is a deny list; a corrupt one must not be treated as empty. */
export class ExclusionRegistryQuarantinedError extends Error {
  constructor(readonly quarantinePath: string, readonly reason = "quarantine file present") {
    super(`Exclusion registry is corrupt and was quarantined at ${quarantinePath}; refusing to change exclusions`);
    this.name = "ExclusionRegistryQuarantinedError";
  }
}

const EXCLUSION_PATH = "exclusions/workspaces.json";

/**
 * The per-workspace posture lock. Exclusion changes for a workspace and forget's
 * posture recheck and deletions hold it, so an include cannot take effect while a
 * forget that reviewed the excluded posture is deleting. Lock order: this lock,
 * then any record lock; never the reverse.
 */
export function exclusionPostureLockPath(workspaceId: string): string {
  return `exclusions/posture/${typedId("workspace", workspaceId)}.json`;
}

/**
 * Lifecycle lock of one physical history store. Activation holds it from claiming the store
 * through creating the binding, and forget from checking that no binding uses the store through
 * removing the claim, so a binding never exists without its claim. Lock order: the posture
 * lock, then this lock, then any record lock.
 */
function historyStoreLockPath(historyStoreId: string): string {
  return `history-store-locks/${typedId("historyStore", historyStoreId)}.json`;
}
const EXCLUSION_RETRIES = 50;

function isExclusionRegistry(value: unknown): value is ExclusionRegistry {
  if (!isObject(value) || !Array.isArray(value["excludedWorkspaceIds"])) return false;
  const ids: unknown[] = value["excludedWorkspaceIds"];
  try {
    for (const id of ids) {
      if (typeof id !== "string") return false;
      decodeTypedId(id, "workspace");
    }
  } catch {
    return false;
  }
  return true;
}

function appendOnly<K, D extends JsonObject>(repo: MutableRepository<K, D>): KeyedRepository<K, D> {
  return { get: (key) => repo.get(key), create: (key, data) => repo.create(key, data) };
}

export function createRecordRepositories(store: RecordStore): RecordRepositories {
  /** Refuse while any quarantined registry exists; only an operator removing it clears this. */
  async function refuseIfQuarantined(): Promise<void> {
    const leftover = await store.findQuarantine(EXCLUSION_PATH);
    if (leftover !== undefined) throw new ExclusionRegistryQuarantinedError(leftover);
  }

  async function changeExclusions(workspaceId: string, add: boolean, options?: ExclusionChangeOptions): Promise<void> {
    typedId("workspace", workspaceId);
    await refuseIfQuarantined();
    if (options?.expectedGeneration !== undefined) {
      await changeExclusionsAt(workspaceId, add, options.expectedGeneration);
      return;
    }
    for (let attempt = 0; attempt < EXCLUSION_RETRIES; attempt += 1) {
      const current = await store.read(EXCLUSION_PATH, isExclusionRegistry, { failClosedOnQuarantine: true });
      if (current.status === "quarantined") {
        throw new ExclusionRegistryQuarantinedError(current.quarantinePath, current.reason);
      }
      const generation = current.status === "ok" ? current.generation : 0;
      const ids = new Set(current.status === "ok" ? current.data.excludedWorkspaceIds : []);
      if (ids.has(workspaceId) === add) {
        if (current.status === "ok" || !add) return;
      }
      if (add) ids.add(workspaceId); else ids.delete(workspaceId);
      try {
        await store.write(
          EXCLUSION_PATH,
          { excludedWorkspaceIds: [...ids].sort() },
          { expectedGeneration: generation, failClosedOnQuarantine: true },
        );
        return;
      } catch (error: unknown) {
        if (error instanceof RecordQuarantinedError) {
          throw new ExclusionRegistryQuarantinedError(error.quarantinePath);
        }
        if (!(error instanceof RecordGenerationConflictError)) throw error;
      }
    }
    throw new Error("Exclusion registry is too contended to update");
  }

  /** One compare-and-set: the registry must still be at the reviewed generation. */
  async function changeExclusionsAt(workspaceId: string, add: boolean, expectedGeneration: number): Promise<void> {
    const current = await store.read(EXCLUSION_PATH, isExclusionRegistry, { failClosedOnQuarantine: true, quarantine: false });
    if (current.status === "quarantined") {
      throw new ExclusionRegistryQuarantinedError(current.quarantinePath, current.reason);
    }
    const actual = current.status === "ok" ? current.generation : 0;
    if (actual !== expectedGeneration) throw new RecordGenerationConflictError(EXCLUSION_PATH, expectedGeneration, actual);
    const ids = new Set(current.status === "ok" ? current.data.excludedWorkspaceIds : []);
    if (add) ids.add(workspaceId); else ids.delete(workspaceId);
    try {
      await store.write(
        EXCLUSION_PATH,
        { excludedWorkspaceIds: [...ids].sort() },
        { expectedGeneration, failClosedOnQuarantine: true },
      );
    } catch (error: unknown) {
      if (error instanceof RecordQuarantinedError) throw new ExclusionRegistryQuarantinedError(error.quarantinePath);
      throw error;
    }
  }

  return {
    views: build<ViewKey, JsonObject>(store, {
      path: (k) => `workspaces/${typedId("workspace", k.workspaceId)}/views/${typedId("view", k.viewId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, viewId: k.viewId }),
    }),
    historyBindings: build<HistoryBindingKey, JsonObject>(store, {
      path: (k) =>
        `workspaces/${typedId("workspace", k.workspaceId)}/history-bindings/${typedId("historyBinding", k.historyBindingId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, historyBindingId: k.historyBindingId }),
      failClosedCreate: true,
      failClosedRead: true,
    }),
    quarantineHistoryBinding: (k, reason) => store.quarantine(
      `workspaces/${typedId("workspace", k.workspaceId)}/history-bindings/${typedId("historyBinding", k.historyBindingId)}.json`,
      reason),
    historyBindingIds: async (workspaceId) => {
      const names = await store.listNames(`workspaces/${typedId("workspace", workspaceId)}/history-bindings`);
      const valid = (id: string): boolean => {
        try { decodeTypedId(id, "historyBinding"); return true; } catch { return false; }
      };
      const ids = names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter(valid);
      const quarantined = names.flatMap((n) => {
        const at = n.indexOf(".json.quarantine.");
        return at > 0 ? [n.slice(0, at)] : [];
      }).filter((id) => valid(id) && !ids.includes(id));
      return { ids: ids.sort(), quarantined: [...new Set(quarantined)].sort() };
    },
    historyStoreClaims: build<HistoryStoreKey, JsonObject>(store, {
      path: (k) => `history-stores/${typedId("historyStore", k.historyStoreId)}.json`,
      identity: (k) => ({ historyStoreId: k.historyStoreId }),
    }),
    withHistoryStoreLock: (k, body) => store.withLock(historyStoreLockPath(k.historyStoreId), body),
    maintenanceRegistrations: build<MaintenanceKey, JsonObject>(store, {
      path: (k) =>
        `workspaces/${typedId("workspace", k.workspaceId)}/maintenance/${typedId("historyBinding", k.historyBindingId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, historyBindingId: k.historyBindingId }),
      failClosedCreate: true,
    }),
    observations: build<ObservationKey, JsonObject>(store, {
      path: (k) =>
        `workspaces/${typedId("workspace", k.workspaceId)}/observations/${freeId("observation", k.observationId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, observationId: k.observationId }),
    }),
    consentAuthorities: build<ConsentAuthorityKey, JsonObject>(store, {
      path: (k) =>
        `workspaces/${typedId("workspace", k.workspaceId)}/consent-authority/${typedId("consentAuthority", k.consentAuthorityRecordId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, consentAuthorityRecordId: k.consentAuthorityRecordId }),
      failClosedCreate: true,
    }),
    operations: build<OperationKey, JsonObject>(store, {
      path: (k) => `operations/${typedId("operationPlan", k.operationId)}.json`,
      identity: (k) => ({ operationId: k.operationId }),
    }),
    receipts: appendOnly(build<ReceiptKey, JsonObject>(store, {
      path: (k) => `consent/${freeId("receipt", k.receiptId)}.json`,
      identity: (k) => ({ receiptId: k.receiptId }),
    })),
    exclusions: {
      get: async (options) => {
        await refuseIfQuarantined();
        return store.read(EXCLUSION_PATH, isExclusionRegistry, {
          failClosedOnQuarantine: true,
          ...(options?.quarantine === undefined ? {} : { quarantine: options.quarantine }),
        });
      },
      exclude: async (id, options) => store.withLock(exclusionPostureLockPath(id), () => changeExclusions(id, true, options)),
      include: async (id, options) => store.withLock(exclusionPostureLockPath(id), () => changeExclusions(id, false, options)),
    },
  };
}
