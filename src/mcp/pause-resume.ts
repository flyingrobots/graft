// G6.8 pause/resume. See docs/design/SURFACE_g6-8-pause-resume.md.

import type { OperationPlan } from "../contracts/operation-plan.js";
import { decodeTypedId, type IdKind } from "../identity/id-codec.js";
import {
  createActivationService,
  isMaintenanceRegistration,
  type ResumeSubject,
} from "./activation.js";
import { createConsentAuthority } from "./consent-authority.js";
import {
  createHistoryBindingService,
  type ConsentGate,
  type HistoryQueryResult,
} from "./history-binding.js";
import { createMutationJournal, type MutationJournal } from "./mutation-journal.js";
import { createRecordRepositories } from "./record-repositories.js";
import { createRecordStore } from "./record-store.js";
import { hasLiveGrant, withGrantLock } from "./durable-grant-maintenance.js";

export interface BindingKey {
  readonly workspaceId: string;
  readonly historyBindingId: string;
}

export interface ResumeInput extends BindingKey {
  readonly idempotencyKey: string;
  /** A track plan that cites this binding and the record generation it was built against. */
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

export interface ConsentCheckEvent {
  readonly phase: "before" | "after";
  /** 1-based count of consent checks made by this service instance. */
  readonly call: number;
}

export interface PauseResumeSeams {
  /** Test seam: lets a race land deterministically around each consent check. */
  readonly onConsentCheck?: (event: ConsentCheckEvent) => Promise<void>;
  /** Test seam: runs after a resume found its grant lapsed and before it pauses the binding again. */
  readonly beforeGrantPause?: () => Promise<void>;
}

export interface PauseResumeService {
  pause(key: BindingKey, reason?: "operator"): Promise<void>;
  resume(input: ResumeInput): Promise<Awaited<ReturnType<MutationJournal["execute"]>>>;
  reconcile(): Promise<Awaited<ReturnType<MutationJournal["reconcile"]>>>;
  status(key: BindingKey): Promise<PauseResumeStatus>;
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

const fenceResource = (key: BindingKey): string => `history-binding/${key.workspaceId}/${key.historyBindingId}`;

function ownPrecondition(plan: OperationPlan, name: string): unknown {
  return Object.hasOwn(plan.preconditions, name) ? plan.preconditions[name] : undefined;
}

/** What a resume plan must say about itself; anything else is refused before the journal sees it. */
function checkPlan(input: ResumeInput): number {
  if (!isTyped(input.workspaceId, "workspace") || !isTyped(input.historyBindingId, "historyBinding")) {
    throw new Error("Malformed binding key");
  }
  if (input.authorityExpiresAt !== undefined && !isIso(input.authorityExpiresAt)) {
    throw new Error("Invalid authorityExpiresAt");
  }
  const { plan } = input;
  if (plan.operation !== "track") throw new Error("Resume requires a track plan");
  if (plan.workspaceId !== input.workspaceId) throw new Error("Plan does not belong to the binding's workspace");
  if (ownPrecondition(plan, "historyBindingId") !== input.historyBindingId) throw new Error("Plan does not cite this binding");
  const generation = ownPrecondition(plan, "bindingGeneration");
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
    throw new Error("Plan does not cite a binding generation");
  }
  return generation;
}

const ownsRegistration = (m: { readonly workspaceId: string; readonly historyBindingId: string }, k: BindingKey): boolean =>
  m.workspaceId === k.workspaceId && m.historyBindingId === k.historyBindingId;

export function createPauseResumeService(options: {
  readonly root: string;
  readonly now: () => Date;
  readonly seams?: PauseResumeSeams;
}): PauseResumeService {
  const { now } = options;
  const store = createRecordStore({ root: options.root });
  const repos = createRecordRepositories(store);
  const consent = createConsentAuthority({ store, repos, now });
  let calls = 0;
  // Every consent decision this service relies on is evaluated at the moment it is needed.
  const gate: ConsentGate = async (workspaceId, id, scope) => {
    calls += 1;
    const call = calls;
    await options.seams?.onConsentCheck?.({ phase: "before", call });
    const ok = await consent.gate(workspaceId, id, scope);
    await options.seams?.onConsentCheck?.({ phase: "after", call });
    return ok;
  };
  const bindings = createHistoryBindingService(repos, now, gate);
  const activation = createActivationService({ root: options.root, now });

  const bindingPath = (k: BindingKey): string => `workspaces/${k.workspaceId}/history-bindings/${k.historyBindingId}.json`;
  const maintenancePath = (k: BindingKey): string => `workspaces/${k.workspaceId}/maintenance/${k.historyBindingId}.json`;
  const readBinding = (k: BindingKey) => store.read(bindingPath(k), isObject, { failClosedOnQuarantine: true });

  /** Generation of the binding record (0 when absent); a quarantined record is an error, never zero. */
  async function fenceGeneration(k: BindingKey): Promise<number> {
    const read = await readBinding(k);
    if (read.status === "quarantined") throw new Error(`History binding is quarantined: ${read.reason}`);
    return read.status === "ok" ? read.generation : 0;
  }

  const journal = createMutationJournal({
    store,
    now,
    fenceReader: (resource) => {
      const [prefix, workspaceId, historyBindingId, ...rest] = resource.split("/");
      if (prefix !== "history-binding" || rest.length > 0 || !isTyped(workspaceId, "workspace") || !isTyped(historyBindingId, "historyBinding")) {
        throw new Error("Malformed fence resource");
      }
      return fenceGeneration({ workspaceId, historyBindingId });
    },
  });

  async function pause(key: BindingKey): Promise<void> {
    if (!isTyped(key.workspaceId, "workspace") || !isTyped(key.historyBindingId, "historyBinding")) {
      throw new Error("Malformed binding key");
    }
    // Absent and quarantined records are errors here: pausing something unreadable proves nothing.
    if ((await fenceGeneration(key)) === 0) throw new Error("History binding does not exist");
    await bindings.pause(key, "operator");
  }

  async function resume(input: ResumeInput) {
    const key: BindingKey = { workspaceId: input.workspaceId, historyBindingId: input.historyBindingId };
    const generation = checkPlan(input);
    const subject: ResumeSubject = { operation: "resume", historyBindingId: input.historyBindingId };
    return journal.execute({
      idempotencyKey: input.idempotencyKey,
      plan: input.plan,
      fence: { resource: fenceResource(key), generation },
      subject,
      apply: async (ctx) => {
        // Without an intact registration nothing would maintain the binding it claims is active.
        const m = await store.read(maintenancePath(key), isMaintenanceRegistration, { failClosedOnQuarantine: true });
        if (m.status === "quarantined") throw new Error(`Maintenance registration is quarantined: ${m.reason}`);
        if (m.status === "absent") throw new Error("Maintenance registration is absent; refusing to resume");
        if (!ownsRegistration(m.data, key)) throw new Error("Maintenance registration belongs to another binding; refusing to resume");
        // A durable-grant binding that lapsed needs fresh host authority before it maintains again.
        const durable = m.data.mode === "durable-grant";
        const resumeBinding = async (): Promise<{ workspaceId: string; historyBindingId: string }> => {
          if (durable && !(await hasLiveGrant(store, key, now))) throw new Error("No live durable grant; refusing to resume");
          // Consent is rechecked inside resume, then fenced again after the write.
          await bindings.resume(key, {
            expectedGeneration: ctx.fence.generation,
            ...(input.authorityExpiresAt === undefined ? {} : { authorityExpiresAt: input.authorityExpiresAt }),
          });
          // A grant that lapsed during the write, or can no longer be verified, pauses the binding again.
          let live: boolean;
          try {
            live = !durable || await hasLiveGrant(store, key, now);
          } catch (error: unknown) {
            await bindings.pause(key, "authority-expired");
            throw error;
          }
          if (!live) {
            await options.seams?.beforeGrantPause?.();
            await bindings.pause(key, "authority-expired");
            throw new Error("Durable grant lapsed during resume; the binding is paused");
          }
          return { workspaceId: key.workspaceId, historyBindingId: key.historyBindingId };
        };
        // The grant checks and the pause that may follow are one step against a renewal or revocation.
        return durable ? withGrantLock(store, key, resumeBinding) : resumeBinding();
      },
    });
  }

  async function status(key: BindingKey): Promise<PauseResumeStatus> {
    // Query first: it may persist an expiry pause, and the generation must reflect that write.
    const queried = await bindings.query(key);
    const read = await readBinding(key);
    const bindingGeneration = read.status === "ok" ? read.generation : 0;
    const binding: HistoryQueryResult = queried.status === "absent" && read.status === "quarantined"
      ? { status: "quarantined", quarantinePath: bindingPath(key), reason: read.reason }
      : queried;
    const m = await store.read(maintenancePath(key), isMaintenanceRegistration, { failClosedOnQuarantine: true });
    const maintenance = m.status === "ok" ? (ownsRegistration(m.data, key) ? "registered" : "quarantined") : m.status;
    const maintaining = maintenance === "registered" && binding.status === "readable" && !binding.frozen
      && binding.binding.lifecycle === "active";
    return { binding, bindingGeneration, maintenance, maintaining };
  }

  return { pause, resume, reconcile: () => activation.reconcile(), status };
}
