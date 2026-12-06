import type { RecordStoreOptions } from "./record-store.js";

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
  canAttachDurableState(workspaceId: string, incarnationId: string): Promise<boolean>;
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

export function createIncarnationRecords(_options: RecordStoreOptions): IncarnationRecords {
  const nope = (): never => { throw new Error("not implemented"); };
  return { create: nope, get: nope, list: nope, transition: nope, canAttachDurableState: nope, replace: nope, quarantine: nope };
}
