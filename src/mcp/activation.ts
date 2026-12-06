// G6.5 transactional activation. See docs/design/SURFACE_g6-5-transactional-activation.md.

import type { OperationPlan } from "../contracts/operation-plan.js";
import type { HistoryBindingInput, HistoryQueryResult } from "./history-binding.js";
import type { MutationJournal } from "./mutation-journal.js";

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

export function createActivationService(_options: { readonly root: string; readonly now: () => Date }): ActivationService {
  throw new Error("not implemented");
}
