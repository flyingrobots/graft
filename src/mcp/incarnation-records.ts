import { decodeTypedId } from "../identity/id-codec.js";
import {
  RecordGenerationConflictError,
  createRecordStore,
  type RecordStoreOptions,
} from "./record-store.js";

const SCHEMA_VERSION = 1;
const STATUSES: readonly IncarnationStatus[] = ["confirmed", "suspect", "replaced", "unknown"];
const ALLOWED_FIELDS = new Set([
  "schemaVersion",
  "workspaceId",
  "incarnationId",
  "incarnationStatus",
  "evidence",
  "previousIncarnationId",
  "successorIncarnationId",
  "statusReason",
  "createdAt",
  "updatedAt",
]);
const ALLOWED_EVIDENCE = new Set(["canonicalRoot", "gitCommonDir", "repositoryFingerprint"]);

/** `replaced` is final; every other posture may move to any different posture. */
const TRANSITIONS: Readonly<Record<IncarnationStatus, readonly IncarnationStatus[]>> = {
  unknown: ["confirmed", "suspect", "replaced"],
  confirmed: ["suspect", "replaced", "unknown"],
  suspect: ["confirmed", "replaced", "unknown"],
  replaced: [],
};

export type IncarnationStatus = "confirmed" | "suspect" | "replaced" | "unknown";

export interface IncarnationRecord {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly incarnationId: string;
  readonly incarnationStatus: IncarnationStatus;
  readonly evidence: {
    readonly canonicalRoot: string;
    readonly gitCommonDir?: string | undefined;
    readonly repositoryFingerprint?: string | undefined;
  };
  readonly previousIncarnationId?: string | undefined;
  /** Set when the record is retired by `replace`; binds a resumed replace to one successor. */
  readonly successorIncarnationId?: string | undefined;
  readonly statusReason?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IncarnationRecords {
  create(record: IncarnationRecord): Promise<{ readonly status: "created" | "exists" }>;
  get(workspaceId: string, incarnationId: string): Promise<
    | { readonly status: "absent" }
    | { readonly status: "ok"; readonly generation: number; readonly data: IncarnationRecord }
    | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string }
  >;
  list(workspaceId: string): Promise<{
    readonly incarnations: readonly IncarnationRecord[];
    readonly quarantined: readonly { readonly incarnationId: string; readonly quarantinePath: string; readonly reason: string }[];
  }>;
  transition(
    workspaceId: string,
    incarnationId: string,
    to: IncarnationStatus,
    options: { readonly expectedGeneration: number; readonly reason: string; readonly now?: string },
  ): Promise<{ readonly generation: number }>;
  /** With `readOnly`, an invalid record is not moved aside (it still cannot attach). */
  canAttachDurableState(workspaceId: string, incarnationId: string, readOnly?: boolean): Promise<boolean>;
  replace(
    workspaceId: string,
    oldIncarnationId: string,
    next: IncarnationRecord,
    reason: string,
  ): Promise<{ readonly status: "replaced" }>;
  quarantine(
    workspaceId: string,
    incarnationId: string,
    reason: string,
  ): Promise<{ readonly status: "absent" } | { readonly status: "quarantined"; readonly quarantinePath: string }>;
}

export class IncarnationTransitionError extends Error {
  constructor(readonly from: IncarnationStatus, readonly to: IncarnationStatus) {
    super(`Illegal incarnation transition ${from} -> ${to}`);
    this.name = "IncarnationTransitionError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function requireString(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected a string");
  return value;
}

function typedIdOf(id: string, kind: "workspace" | "incarnation"): string {
  decodeTypedId(id, kind);
  return id;
}

export function isIncarnationRecord(value: unknown): value is IncarnationRecord {
  if (!isObject(value)) return false;
  if (Object.keys(value).some((key) => !ALLOWED_FIELDS.has(key))) return false;
  const evidence = value["evidence"];
  if (!isObject(evidence) || Object.keys(evidence).some((key) => !ALLOWED_EVIDENCE.has(key))) return false;
  try {
    typedIdOf(requireString(value["workspaceId"]), "workspace");
    typedIdOf(requireString(value["incarnationId"]), "incarnation");
    if (value["previousIncarnationId"] !== undefined) typedIdOf(requireString(value["previousIncarnationId"]), "incarnation");
    if (value["successorIncarnationId"] !== undefined) typedIdOf(requireString(value["successorIncarnationId"]), "incarnation");
  } catch {
    return false;
  }
  return value["schemaVersion"] === SCHEMA_VERSION
    && STATUSES.includes(value["incarnationStatus"] as IncarnationStatus)
    && typeof evidence["canonicalRoot"] === "string"
    && optionalString(evidence["gitCommonDir"])
    && optionalString(evidence["repositoryFingerprint"])
    && optionalString(value["statusReason"])
    && typeof value["createdAt"] === "string"
    && typeof value["updatedAt"] === "string";
}

function recordPath(workspaceId: string, incarnationId: string): string {
  return `workspaces/${typedIdOf(workspaceId, "workspace")}/incarnations/${typedIdOf(incarnationId, "incarnation")}/metadata.json`;
}

export function createIncarnationRecords(options: RecordStoreOptions): IncarnationRecords {
  const store = createRecordStore(options);

  const read = async (workspaceId: string, incarnationId: string, readOnly: boolean) =>
    store.read(recordPath(workspaceId, incarnationId), (value): value is IncarnationRecord =>
      isIncarnationRecord(value) && value.workspaceId === workspaceId && value.incarnationId === incarnationId,
      { failClosedOnQuarantine: true, quarantine: !readOnly });
  const get: IncarnationRecords["get"] = async (workspaceId, incarnationId) => read(workspaceId, incarnationId, false);

  const create: IncarnationRecords["create"] = async (record) => {
    if (!isIncarnationRecord(record)) throw new Error("Refusing invalid incarnation record");
    try {
      await store.write(recordPath(record.workspaceId, record.incarnationId), record, { expectedGeneration: 0, failClosedOnQuarantine: true });
      return { status: "created" };
    } catch (error: unknown) {
      if (error instanceof RecordGenerationConflictError) return { status: "exists" };
      throw error;
    }
  };

  const transition: IncarnationRecords["transition"] = async (workspaceId, incarnationId, to, opts) => {
    const current = await get(workspaceId, incarnationId);
    if (current.status !== "ok") throw new Error(`Cannot transition an incarnation that is ${current.status}`);
    const from = current.data.incarnationStatus;
    if (!TRANSITIONS[from].includes(to)) throw new IncarnationTransitionError(from, to);
    const next: IncarnationRecord = {
      ...current.data,
      incarnationStatus: to,
      statusReason: opts.reason,
      updatedAt: opts.now ?? new Date().toISOString(),
    };
    // The write is fenced on the caller's generation, so a stale caller loses.
    return store.write(recordPath(workspaceId, incarnationId), next, { expectedGeneration: opts.expectedGeneration });
  };

  return {
    create,
    get,
    async list(workspaceId) {
      const names = await store.listNames(`workspaces/${typedIdOf(workspaceId, "workspace")}/incarnations`);
      const incarnations: IncarnationRecord[] = [];
      const quarantined: { incarnationId: string; quarantinePath: string; reason: string }[] = [];
      for (const name of [...names].sort()) {
        try {
          decodeTypedId(name, "incarnation");
        } catch {
          continue;
        }
        const result = await get(workspaceId, name);
        if (result.status === "ok") incarnations.push(result.data);
        else if (result.status === "quarantined") {
          quarantined.push({ incarnationId: name, quarantinePath: result.quarantinePath, reason: result.reason });
        }
      }
      return { incarnations, quarantined };
    },
    transition,
    async canAttachDurableState(workspaceId, incarnationId, readOnly = false) {
      const result = await read(workspaceId, incarnationId, readOnly);
      return result.status === "ok" && result.data.incarnationStatus === "confirmed";
    },
    async replace(workspaceId, oldIncarnationId, next, reason) {
      if (next.workspaceId !== workspaceId || next.incarnationId === oldIncarnationId) {
        throw new Error("Refusing a successor that is not a new incarnation of the same workspace");
      }
      const successor: IncarnationRecord = { ...next, previousIncarnationId: oldIncarnationId };
      if (!isIncarnationRecord(successor)) throw new Error("Refusing invalid incarnation record");
      const old = await get(workspaceId, oldIncarnationId);
      if (old.status !== "ok") throw new Error(`Cannot replace an incarnation that is ${old.status}`);
      if (old.data.successorIncarnationId !== undefined && old.data.successorIncarnationId !== next.incarnationId) {
        throw new Error("The incarnation was already replaced by a different successor");
      }
      if (old.data.incarnationStatus !== "replaced") {
        if (!TRANSITIONS[old.data.incarnationStatus].includes("replaced")) {
          throw new IncarnationTransitionError(old.data.incarnationStatus, "replaced");
        }
      }
      if (old.data.incarnationStatus !== "replaced" || old.data.successorIncarnationId === undefined) {
        const retired: IncarnationRecord = {
          ...old.data,
          incarnationStatus: "replaced",
          successorIncarnationId: next.incarnationId,
          statusReason: old.data.incarnationStatus === "replaced" ? old.data.statusReason : reason,
          updatedAt: new Date().toISOString(),
        };
        await store.write(recordPath(workspaceId, oldIncarnationId), retired, { expectedGeneration: old.generation });
      }
      const created = await create(successor);
      if (created.status === "exists") {
        const existing = await get(workspaceId, next.incarnationId);
        if (existing.status !== "ok" || existing.data.previousIncarnationId !== oldIncarnationId) {
          throw new Error("A different incarnation record already holds the successor id");
        }
      }
      return { status: "replaced" };
    },
    async quarantine(workspaceId, incarnationId, reason) {
      const result = await store.quarantine(recordPath(workspaceId, incarnationId), reason);
      return result.status === "quarantined" ? { status: "quarantined", quarantinePath: result.quarantinePath } : { status: "absent" };
    },
  };
}
