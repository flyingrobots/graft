import {
  RecordGenerationConflictError,
  createRecordStore,
  type RecordStoreOptions,
} from "./record-store.js";

const WORKSPACE_ID_PATTERN = /^ws_[a-z2-7]{26,}$/;
const METADATA_SCHEMA_VERSION = 1;
const FORBIDDEN_FIELDS = [
  "recordState",
  "exclusionPolicy",
  "historyStoreId",
  "history",
  "trackingAuthorization",
] as const;
const ALLOWED_FIELDS = new Set([
  "schemaVersion",
  "workspaceId",
  "displayName",
  "canonicalRoot",
  "gitCommonDir",
  "sanitizedRemotes",
  "incarnationId",
  "historyBindingIds",
  "storage",
  "createdAt",
  "lastObservedAt",
  "retention",
]);

export interface WorkspaceMetadata {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly displayName: string;
  readonly canonicalRoot: string;
  readonly gitCommonDir?: string | undefined;
  readonly sanitizedRemotes: readonly string[];
  readonly incarnationId: string;
  readonly historyBindingIds: readonly string[];
  readonly storage: { readonly registry: string; readonly cache: string };
  readonly createdAt: string;
  readonly lastObservedAt: string;
  readonly retention: {
    readonly cachePolicy: string;
    readonly workspaceBudgetBytes: number;
    readonly ttlDays: number;
  };
}

export type WorkspaceGetResult =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly generation: number; readonly data: WorkspaceMetadata }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface WorkspaceListResult {
  readonly workspaces: readonly WorkspaceMetadata[];
  readonly quarantined: readonly { readonly workspaceId: string; readonly quarantinePath: string; readonly reason: string }[];
}

export interface WorkspaceRecordRegistry {
  create(metadata: WorkspaceMetadata): Promise<{ readonly status: "created" | "exists" }>;
  get(workspaceId: string): Promise<WorkspaceGetResult>;
  list(): Promise<WorkspaceListResult>;
  quarantine(
    workspaceId: string,
    reason: string,
  ): Promise<{ readonly status: "absent" } | { readonly status: "quarantined"; readonly quarantinePath: string }>;
  /**
   * Moves `lastObservedAt` forward by a generation-fenced write. Never moves it backwards:
   * a record already at or past `observedAt` reads as `current` and is not rewritten.
   */
  touchObserved(
    workspaceId: string,
    observedAt: string,
  ): Promise<{ readonly status: "touched" | "current" | "absent" | "quarantined" }>;
  /** True when a record of this workspace was moved aside and still sits beside the (missing) record. */
  hasQuarantined(workspaceId: string): Promise<boolean>;
}

const TOUCH_RETRIES = 50;

export function isWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && WORKSPACE_ID_PATTERN.test(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isWorkspaceMetadata(value: unknown): value is WorkspaceMetadata {
  if (!isObject(value)) return false;
  for (const field of FORBIDDEN_FIELDS) if (field in value) return false;
  if (Object.keys(value).some((key) => !ALLOWED_FIELDS.has(key))) return false;
  const storage = value["storage"];
  const retention = value["retention"];
  return value["schemaVersion"] === METADATA_SCHEMA_VERSION
    && isWorkspaceId(value["workspaceId"])
    && typeof value["displayName"] === "string"
    && typeof value["canonicalRoot"] === "string"
    && (value["gitCommonDir"] === undefined || typeof value["gitCommonDir"] === "string")
    && isStringArray(value["sanitizedRemotes"])
    && typeof value["incarnationId"] === "string"
    && isStringArray(value["historyBindingIds"])
    && isObject(storage) && typeof storage["registry"] === "string" && typeof storage["cache"] === "string"
    && typeof value["createdAt"] === "string"
    && typeof value["lastObservedAt"] === "string"
    && isObject(retention)
    && typeof retention["cachePolicy"] === "string"
    && typeof retention["workspaceBudgetBytes"] === "number"
    && typeof retention["ttlDays"] === "number";
}

function assertWorkspaceId(workspaceId: string): void {
  if (!isWorkspaceId(workspaceId)) {
    throw new Error("Refusing workspace id that is not a typed workspace id");
  }
}

function metadataPath(workspaceId: string): string {
  return `workspaces/${workspaceId}/metadata.json`;
}

export function createWorkspaceRecordRegistry(options: RecordStoreOptions): WorkspaceRecordRegistry {
  const store = createRecordStore(options);

  async function get(workspaceId: string): Promise<WorkspaceGetResult> {
    assertWorkspaceId(workspaceId);
    const result = await store.read(metadataPath(workspaceId), (value): value is WorkspaceMetadata =>
      isWorkspaceMetadata(value) && value.workspaceId === workspaceId);
    return result;
  }

  return {
    async create(metadata) {
      assertWorkspaceId(metadata.workspaceId);
      if (!isWorkspaceMetadata(metadata)) {
        throw new Error("Refusing invalid workspace metadata");
      }
      try {
        await store.write(metadataPath(metadata.workspaceId), metadata, { expectedGeneration: 0 });
        return { status: "created" };
      } catch (error: unknown) {
        if (error instanceof RecordGenerationConflictError) return { status: "exists" };
        throw error;
      }
    },

    get,

    async list() {
      const names = await store.listNames("workspaces");
      const workspaces: WorkspaceMetadata[] = [];
      const quarantined: { workspaceId: string; quarantinePath: string; reason: string }[] = [];
      for (const name of names.filter(isWorkspaceId).sort()) {
        const result = await get(name);
        if (result.status === "ok") workspaces.push(result.data);
        else if (result.status === "quarantined") {
          quarantined.push({ workspaceId: name, quarantinePath: result.quarantinePath, reason: result.reason });
        }
      }
      return { workspaces, quarantined };
    },

    async touchObserved(workspaceId, observedAt) {
      const at = Date.parse(observedAt);
      if (!Number.isFinite(at)) throw new RangeError("observedAt must be an ISO timestamp");
      for (let attempt = 0; attempt < TOUCH_RETRIES; attempt += 1) {
        const current = await get(workspaceId);
        if (current.status === "absent") return { status: "absent" };
        if (current.status === "quarantined") return { status: "quarantined" };
        if (Date.parse(current.data.lastObservedAt) >= at) return { status: "current" };
        try {
          await store.write(metadataPath(workspaceId), { ...current.data, lastObservedAt: observedAt }, {
            expectedGeneration: current.generation,
          });
          return { status: "touched" };
        } catch (error: unknown) {
          if (!(error instanceof RecordGenerationConflictError)) throw error;
        }
      }
      throw new Error("Could not update lastObservedAt: the record kept changing");
    },

    async hasQuarantined(workspaceId) {
      assertWorkspaceId(workspaceId);
      return (await store.findQuarantine(metadataPath(workspaceId))) !== undefined;
    },

    async quarantine(workspaceId, reason) {
      assertWorkspaceId(workspaceId);
      const result = await store.quarantine(metadataPath(workspaceId), reason);
      if (result.status === "quarantined") {
        return { status: "quarantined", quarantinePath: result.quarantinePath };
      }
      return { status: "absent" };
    },
  };
}
