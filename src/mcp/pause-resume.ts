// G6.8 pause/resume. See docs/design/SURFACE_g6-8-pause-resume.md.

import type { OperationPlan } from "../contracts/operation-plan.js";
import type { HistoryQueryResult, PauseReason } from "./history-binding.js";
import type { MutationJournal } from "./mutation-journal.js";

export interface BindingKey {
  readonly workspaceId: string;
  readonly historyBindingId: string;
}

export interface ResumeInput extends BindingKey {
  readonly idempotencyKey: string;
  readonly plan: OperationPlan;
  readonly authorityExpiresAt?: string;
}

export interface PauseResumeStatus {
  readonly binding: HistoryQueryResult;
  /** Record generation of the binding (0 when absent); a track plan cites it. */
  readonly bindingGeneration: number;
  readonly maintenance: "registered" | "absent" | "quarantined";
  readonly maintaining: boolean;
}

export interface PauseResumeSeams {
  /** Test seam: runs after a consent check and before the binding write. */
  readonly afterConsentCheck?: () => Promise<void>;
}

export interface PauseResumeService {
  pause(key: BindingKey, reason?: Extract<PauseReason, "operator">): Promise<void>;
  resume(input: ResumeInput): Promise<Awaited<ReturnType<MutationJournal["execute"]>>>;
  reconcile(): Promise<Awaited<ReturnType<MutationJournal["reconcile"]>>>;
  status(key: BindingKey): Promise<PauseResumeStatus>;
}

export function createPauseResumeService(_options: {
  readonly root: string;
  readonly now: () => Date;
  readonly seams?: PauseResumeSeams;
}): PauseResumeService {
  const notYet = (): never => { throw new Error("not implemented"); };
  return { pause: notYet, resume: notYet, reconcile: notYet, status: notYet };
}
