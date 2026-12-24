// Mutation journal (G5.4): idempotent prepare/commit records with generation
// fencing and startup reconciliation. See
// docs/design/SURFACE_g5-4-mutation-journal.md.

import * as crypto from "node:crypto";
import { checkPlanFresh, type OperationPlan } from "../contracts/operation-plan.js";
import { RecordGenerationConflictError, type RecordStore } from "./record-store.js";

const JOURNAL_DIR = "journal";
const OPERATION_ID = /^mut_[0-9a-f]{32}$/;

export type JournalState = "prepared" | "committed" | "aborted" | "quarantined";

export interface FenceRef {
  readonly resource: string;
  readonly generation: number;
}

export interface JournalRecord {
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly planId: string;
  readonly planDigest: string;
  readonly fence: FenceRef;
  /** What the operation intends to apply, so a probe can tell its own effect from a rival's. */
  readonly subject?: unknown;
  readonly state: JournalState;
  readonly attempts: number;
  readonly result?: unknown;
  readonly reason?: string;
}

export interface ApplyContext {
  /** False once recovery has settled this operation; apply must then stop before mutating. */
  readonly stillPrepared: () => Promise<boolean>;
  readonly operationId: string;
  readonly fence: FenceRef;
}

export interface ExecuteInput {
  readonly idempotencyKey: string;
  readonly plan: OperationPlan;
  readonly fence: FenceRef;
  /** JSON-safe description of the intended effect; stored in the prepared record for reconcile. */
  readonly subject?: unknown;
  /**
   * Performs the mutation. It must advance the fenced resource by
   * compare-and-set against `ctx.fence.generation`; that CAS is the fence.
   * The result must survive a JSON round trip.
   */
  readonly apply: (ctx: ApplyContext) => Promise<unknown>;
}

export type RefusalReason =
  | "OPERATION_PLAN_STALE"
  | "FENCE_STALE"
  | "IDEMPOTENCY_KEY_REUSED"
  | "IN_PROGRESS"
  | "OPERATION_QUARANTINED"
  | "APPLY_FAILED";

export type ExecuteResult =
  | { readonly status: "committed"; readonly operationId: string; readonly replayed: boolean; readonly result: unknown }
  | { readonly status: "refused"; readonly reason: RefusalReason; readonly operationId?: string; readonly detail?: string };

export type ProbeOutcome =
  | { readonly outcome: "applied"; readonly result: unknown }
  | { readonly outcome: "not-applied" }
  | { readonly outcome: "indeterminate" };

export interface ReconcileReport {
  readonly committed: readonly string[];
  readonly aborted: readonly string[];
  readonly quarantined: readonly string[];
  readonly corrupt: readonly string[];
  /** Left prepared because the caller's exclusion could not be entered; present only when any were. */
  readonly pending?: readonly string[];
}

export interface ReconcileOptions {
  /**
   * Whether this caller owns operations on a fenced resource. Consumers share one journal
   * directory, so a prepared record on a resource it does not own is left for its owner.
   */
  readonly owns?: (fenceResource: string) => boolean;
  /**
   * Runs `settle` (re-read, probe and verdict write) while excluding a live run of the same
   * operation. If it rejects without calling `settle`, the record stays prepared for a later pass.
   */
  readonly exclusive?: (record: JournalRecord, settle: () => Promise<void>) => Promise<void>;
}

export interface MutationJournalOptions {
  readonly store: RecordStore;
  /** Current generation of a fenced resource. */
  readonly fenceReader: (resource: string) => Promise<number>;
  readonly now: () => Date;
}

export interface MutationJournal {
  execute(input: ExecuteInput): Promise<ExecuteResult>;
  /** Startup repair of every prepared record; never guesses. */
  reconcile(probe: (record: JournalRecord) => Promise<ProbeOutcome>, options?: ReconcileOptions): Promise<ReconcileReport>;
  inspect(idempotencyKey: string): Promise<JournalRecord | undefined>;
}

const STATES: ReadonlySet<string> = new Set(["prepared", "committed", "aborted", "quarantined"]);

function isFenceRef(value: unknown): value is FenceRef {
  if (typeof value !== "object" || value === null) return false;
  const f = value as Record<string, unknown>;
  return typeof f["resource"] === "string" && typeof f["generation"] === "number";
}

function isJournalRecord(value: unknown): value is JournalRecord {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const fence: unknown = v["fence"];
  return (
    typeof v["operationId"] === "string" && OPERATION_ID.test(v["operationId"]) &&
    typeof v["idempotencyKey"] === "string" &&
    typeof v["planId"] === "string" &&
    typeof v["planDigest"] === "string" &&
    isFenceRef(fence) &&
    typeof v["state"] === "string" && STATES.has(v["state"]) &&
    typeof v["attempts"] === "number"
  );
}

export function operationIdFor(idempotencyKey: string): string {
  return `mut_${crypto.createHash("sha256").update(idempotencyKey, "utf8").digest("hex").slice(0, 32)}`;
}

const recordPath = (operationId: string): string => `${JOURNAL_DIR}/${operationId}.json`;

const refuse = (reason: RefusalReason, operationId?: string, detail?: string): ExecuteResult => ({
  status: "refused",
  reason,
  ...(operationId === undefined ? {} : { operationId }),
  ...(detail === undefined ? {} : { detail }),
});

export function createMutationJournal(options: MutationJournalOptions): MutationJournal {
  const { store, fenceReader, now } = options;

  async function load(operationId: string) {
    return store.read(recordPath(operationId), isJournalRecord, { failClosedOnQuarantine: true });
  }

  function put(record: JournalRecord, expectedGeneration: number): Promise<{ readonly generation: number }> {
    return store.write(recordPath(record.operationId), record, { expectedGeneration, failClosedOnQuarantine: true });
  }

  /** Decide what an existing record means for this request; undefined means proceed. */
  function judge(existing: JournalRecord, input: ExecuteInput): ExecuteResult | undefined {
    if (existing.planDigest !== input.plan.planDigest) return refuse("IDEMPOTENCY_KEY_REUSED", existing.operationId);
    switch (existing.state) {
      case "committed":
        return { status: "committed", operationId: existing.operationId, replayed: true, result: existing.result };
      case "prepared":
        return refuse("IN_PROGRESS", existing.operationId);
      case "quarantined":
        return refuse("OPERATION_QUARANTINED", existing.operationId, existing.reason);
      case "aborted":
        return undefined;
    }
  }

  async function execute(input: ExecuteInput): Promise<ExecuteResult> {
    const operationId = operationIdFor(input.idempotencyKey);
    const current = await load(operationId);
    if (current.status === "quarantined") return refuse("OPERATION_QUARANTINED", operationId, current.reason);
    let expected = 0;
    let attempts = 0;
    if (current.status === "ok") {
      const verdict = judge(current.data, input);
      if (verdict !== undefined) return verdict;
      expected = current.generation;
      attempts = current.data.attempts;
    }

    const fresh = checkPlanFresh(input.plan, now());
    if (!fresh.ok) return refuse("OPERATION_PLAN_STALE", operationId, fresh.detail);
    if ((await fenceReader(input.fence.resource)) !== input.fence.generation) {
      return refuse("FENCE_STALE", operationId);
    }

    const prepared: JournalRecord = {
      operationId,
      idempotencyKey: input.idempotencyKey,
      planId: input.plan.planId,
      planDigest: input.plan.planDigest,
      fence: input.fence,
      ...(input.subject === undefined ? {} : { subject: input.subject }),
      state: "prepared",
      attempts: attempts + 1,
    };
    let preparedGeneration: number;
    try {
      preparedGeneration = (await put(prepared, expected)).generation;
    } catch (error: unknown) {
      if (!(error instanceof RecordGenerationConflictError)) throw error;
      // Lost the race to another executor of this key: report what it left.
      const winner = await load(operationId);
      if (winner.status === "ok") {
        return judge(winner.data, input) ?? refuse("IN_PROGRESS", operationId);
      }
      return refuse("OPERATION_QUARANTINED", operationId);
    }

    if ((await fenceReader(input.fence.resource)) !== input.fence.generation) {
      await put({ ...prepared, state: "aborted", reason: "FENCE_STALE" }, preparedGeneration);
      return refuse("FENCE_STALE", operationId);
    }

    let result: unknown;
    try {
      result = await input.apply({
        operationId,
        fence: input.fence,
        stillPrepared: async () => {
          const seen = await load(operationId);
          return seen.status === "ok" && seen.generation === preparedGeneration;
        },
      });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : "apply failed";
      try {
        await put({ ...prepared, state: "aborted", reason: detail }, preparedGeneration);
      } catch (conflict: unknown) {
        // Recovery settled this operation first; its verdict stands.
        if (!(conflict instanceof RecordGenerationConflictError)) throw conflict;
      }
      return refuse("APPLY_FAILED", operationId, detail);
    }
    // A lost write here leaves `prepared`, which reconcile resolves by probe.
    try {
      await put({ ...prepared, state: "committed", result }, preparedGeneration);
    } catch (error: unknown) {
      if (!(error instanceof RecordGenerationConflictError)) throw error;
      // Recovery settled this operation between the mutation and this write: report its record.
      const settled = await load(operationId);
      return (settled.status === "ok" ? judge(settled.data, input) : undefined)
        ?? refuse("OPERATION_QUARANTINED", operationId, "applied, but its journal record says otherwise");
    }
    return { status: "committed", operationId, replayed: false, result };
  }

  async function reconcile(probe: (record: JournalRecord) => Promise<ProbeOutcome>, options: ReconcileOptions = {}): Promise<ReconcileReport> {
    const committed: string[] = [];
    const aborted: string[] = [];
    const quarantined: string[] = [];
    const corrupt: string[] = [];
    const pending: string[] = [];
    const names = (await store.listNames(JOURNAL_DIR)).filter((n) => n.endsWith(".json")).sort();
    for (const name of names) {
      const rel = `${JOURNAL_DIR}/${name}`;
      const read = await store.read(rel, isJournalRecord);
      if (read.status === "quarantined") {
        corrupt.push(name);
        continue;
      }
      if (read.status !== "ok" || read.data.state !== "prepared") continue;
      if (options.owns?.(read.data.fence.resource) === false) continue;
      if (options.exclusive === undefined) {
        await settle(read.data, read.generation);
        continue;
      }
      const progress = { entered: false };
      try {
        await options.exclusive(read.data, async () => {
          progress.entered = true;
          const again = await store.read(rel, isJournalRecord, { quarantine: false });
          if (again.status === "ok" && again.data.state === "prepared") await settle(again.data, again.generation);
        });
      } catch (error: unknown) {
        if (progress.entered) throw error;
        pending.push(read.data.operationId);
      }
    }
    return { committed, aborted, quarantined, corrupt, ...(pending.length === 0 ? {} : { pending }) };

    async function settle(record: JournalRecord, generation: number): Promise<void> {
      let verdict: ProbeOutcome;
      let reason: string | undefined;
      try {
        verdict = await probe(record);
      } catch (error: unknown) {
        verdict = { outcome: "indeterminate" };
        reason = `probe failed: ${error instanceof Error ? error.message : "unknown"}`;
      }
      let next: JournalRecord;
      if (verdict.outcome === "applied") {
        next = { ...record, state: "committed", result: verdict.result };
        committed.push(record.operationId);
      } else if (verdict.outcome === "not-applied") {
        next = { ...record, state: "aborted", reason: "not applied before restart" };
        aborted.push(record.operationId);
      } else {
        next = { ...record, state: "quarantined", reason: reason ?? "outcome indeterminate after restart" };
        quarantined.push(record.operationId);
      }
      await put(next, generation);
    }
  }

  async function inspect(idempotencyKey: string): Promise<JournalRecord | undefined> {
    const read = await load(operationIdFor(idempotencyKey));
    return read.status === "ok" ? read.data : undefined;
  }

  return { execute, reconcile, inspect };
}
