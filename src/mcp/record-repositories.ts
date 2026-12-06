import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import type { RecordReadResult, RecordStore } from "./record-store.js";
import { RecordGenerationConflictError } from "./record-store.js";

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
}

function build<K, D extends JsonObject>(store: RecordStore, spec: Spec<K>, mutable: boolean): MutableRepository<K, D> {
  const guardFor = (key: K) => (value: unknown): value is D => {
    if (!isObject(value)) return false;
    return Object.entries(spec.identity(key)).every(([field, id]) => value[field] === id);
  };
  const assertIdentity = (key: K, data: D): void => {
    if (!guardFor(key)(data)) throw new Error("Record identity does not match its key");
  };
  return {
    get: (key) => store.read(spec.path(key), guardFor(key)),
    create(key, data) {
      const rel = spec.path(key);
      assertIdentity(key, data);
      return store.write(rel, data, { expectedGeneration: 0 });
    },
    update(key, data, expectedGeneration) {
      if (!mutable) throw new Error("This record kind is append-only");
      const rel = spec.path(key);
      assertIdentity(key, data);
      return store.write(rel, data, { expectedGeneration });
    },
  };
}

export interface ViewKey { readonly workspaceId: string; readonly viewId: string }
export interface HistoryBindingKey { readonly workspaceId: string; readonly historyBindingId: string }
export interface ObservationKey { readonly workspaceId: string; readonly observationId: string }
export interface OperationKey { readonly operationId: string }
export interface ReceiptKey { readonly receiptId: string }

export interface ExclusionRegistry extends JsonObject {
  readonly excludedWorkspaceIds: readonly string[];
}

export interface RecordRepositories {
  readonly views: MutableRepository<ViewKey, JsonObject>;
  readonly historyBindings: MutableRepository<HistoryBindingKey, JsonObject>;
  readonly observations: MutableRepository<ObservationKey, JsonObject>;
  readonly operations: MutableRepository<OperationKey, JsonObject>;
  /** Append-only consent receipts: create and get only. */
  readonly receipts: KeyedRepository<ReceiptKey, JsonObject>;
  readonly exclusions: {
    get(): Promise<RecordReadResult<ExclusionRegistry>>;
    exclude(workspaceId: string): Promise<void>;
    include(workspaceId: string): Promise<void>;
  };
}

const EXCLUSION_PATH = "exclusions/workspaces.json";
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

export function createRecordRepositories(store: RecordStore): RecordRepositories {
  async function changeExclusions(workspaceId: string, add: boolean): Promise<void> {
    typedId("workspace", workspaceId);
    for (let attempt = 0; attempt < EXCLUSION_RETRIES; attempt += 1) {
      const current = await store.read(EXCLUSION_PATH, isExclusionRegistry);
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
          { expectedGeneration: generation },
        );
        return;
      } catch (error: unknown) {
        if (!(error instanceof RecordGenerationConflictError)) throw error;
      }
    }
    throw new Error("Exclusion registry is too contended to update");
  }

  return {
    views: build<ViewKey, JsonObject>(store, {
      path: (k) => `workspaces/${typedId("workspace", k.workspaceId)}/views/${typedId("view", k.viewId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, viewId: k.viewId }),
    }, true),
    historyBindings: build<HistoryBindingKey, JsonObject>(store, {
      path: (k) =>
        `workspaces/${typedId("workspace", k.workspaceId)}/history-bindings/${typedId("historyBinding", k.historyBindingId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, historyBindingId: k.historyBindingId }),
    }, true),
    observations: build<ObservationKey, JsonObject>(store, {
      path: (k) =>
        `workspaces/${typedId("workspace", k.workspaceId)}/observations/${freeId("observation", k.observationId)}.json`,
      identity: (k) => ({ workspaceId: k.workspaceId, observationId: k.observationId }),
    }, true),
    operations: build<OperationKey, JsonObject>(store, {
      path: (k) => `operations/${typedId("operationPlan", k.operationId)}.json`,
      identity: (k) => ({ operationId: k.operationId }),
    }, true),
    receipts: build<ReceiptKey, JsonObject>(store, {
      path: (k) => `consent/${freeId("receipt", k.receiptId)}.json`,
      identity: (k) => ({ receiptId: k.receiptId }),
    }, false),
    exclusions: {
      get: () => store.read(EXCLUSION_PATH, isExclusionRegistry),
      exclude: (id) => changeExclusions(id, true),
      include: (id) => changeExclusions(id, false),
    },
  };
}
