// Replacement detection (G8.6): compares the recorded incarnation evidence with
// what a caller observes at the location now and persists an honest posture.
// See docs/design/SURFACE_g8-6-replacement-detection.md.

import { decodeTypedId } from "../identity/id-codec.js";
import {
  IncarnationTransitionError,
  createIncarnationRecords,
  type IncarnationStatus,
} from "./incarnation-records.js";
import { RecordGenerationConflictError, RecordQuarantinedError, type RecordStoreOptions } from "./record-store.js";

export interface IncarnationEvidence {
  readonly canonicalRoot: string;
  readonly gitCommonDir?: string | undefined;
  readonly repositoryFingerprint?: string | undefined;
}

export interface ReplacementDetectorOptions extends RecordStoreOptions {
  /** Test seam: runs after the posture is computed and before it is written. */
  readonly detectorHooks?: { readonly beforeTransition?: () => Promise<void> };
}

export type DurableAttachment = "allowed" | "blocked";

export type ReplacementDetection =
  | { readonly status: "confirmed"; readonly durableAttachment: "allowed" }
  | { readonly status: "suspect" | "unknown"; readonly durableAttachment: "blocked"; readonly reason: string }
  | {
    readonly status: "replaced";
    readonly durableAttachment: "blocked";
    readonly reason: "WORKSPACE_REPLACED";
    readonly workspaceId: string;
    readonly previousIncarnationId: string;
  };

export interface ReplacementDetector {
  detect(workspaceId: string, incarnationId: string, observed: IncarnationEvidence | null): Promise<ReplacementDetection>;
  /** True only when the persisted-and-observed posture is `confirmed`. */
  canAttachDurableState(workspaceId: string, incarnationId: string, observed: IncarnationEvidence | null): Promise<boolean>;
}

const FIELDS = ["canonicalRoot", "gitCommonDir", "repositoryFingerprint"] as const;
const RANK: Readonly<Record<IncarnationStatus, number>> = { confirmed: 0, unknown: 1, suspect: 2, replaced: 3 };
const MAX_ATTEMPTS = 8;

/** Reads caller evidence once, through own data descriptors, into a fresh plain object. */
function copyEvidence(value: unknown): IncarnationEvidence {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Evidence must be a plain object");
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new TypeError("Evidence must be a plain object");
  const out: Record<string, string> = {};
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key as string];
    if (typeof key !== "string" || !(FIELDS as readonly string[]).includes(key)) throw new TypeError("Unknown evidence field");
    if (descriptor === undefined || !("value" in descriptor) || typeof descriptor.value !== "string") {
      throw new TypeError("Evidence fields must be string data properties");
    }
    out[key] = descriptor.value;
  }
  if (out["canonicalRoot"] === undefined) throw new TypeError("Evidence needs a canonicalRoot");
  return out as unknown as IncarnationEvidence;
}

export function classifyIncarnationEvidence(
  recorded: IncarnationEvidence,
  observed: IncarnationEvidence | null,
): { readonly status: IncarnationStatus; readonly reason: string } {
  const was = copyEvidence(recorded);
  if (observed === null) return { status: "unknown", reason: "no observed evidence" };
  const now = copyEvidence(observed);
  if (
    was.repositoryFingerprint !== undefined && now.repositoryFingerprint !== undefined
    && was.repositoryFingerprint !== now.repositoryFingerprint
  ) {
    return { status: "replaced", reason: "repository fingerprint mismatch" };
  }
  if (was.canonicalRoot !== now.canonicalRoot) return { status: "suspect", reason: "canonical root conflict" };
  if (was.gitCommonDir !== undefined && now.gitCommonDir !== undefined && was.gitCommonDir !== now.gitCommonDir) {
    return { status: "suspect", reason: "git common dir conflict" };
  }
  if (was.repositoryFingerprint === undefined || now.repositoryFingerprint === undefined) {
    return { status: "unknown", reason: "repository fingerprint missing" };
  }
  if ((was.gitCommonDir === undefined) !== (now.gitCommonDir === undefined)) {
    return { status: "unknown", reason: "git common dir missing on one side" };
  }
  return { status: "confirmed", reason: "evidence matches" };
}

function blocked(status: "suspect" | "unknown", reason: string): ReplacementDetection {
  return { status, durableAttachment: "blocked", reason };
}

function present(status: IncarnationStatus, reason: string, workspaceId: string, incarnationId: string): ReplacementDetection {
  if (status === "confirmed") return { status, durableAttachment: "allowed" };
  if (status === "replaced") {
    return { status, durableAttachment: "blocked", reason: "WORKSPACE_REPLACED", workspaceId, previousIncarnationId: incarnationId };
  }
  return blocked(status, reason);
}

export function createReplacementDetector(options: ReplacementDetectorOptions): ReplacementDetector {
  const { detectorHooks, ...storeOptions } = options;
  const incarnations = createIncarnationRecords(storeOptions);

  async function detect(workspaceId: string, incarnationId: string, observedInput: IncarnationEvidence | null): Promise<ReplacementDetection> {
    if (typeof workspaceId !== "string" || typeof incarnationId !== "string") throw new TypeError("Ids must be strings");
    decodeTypedId(workspaceId, "workspace");
    decodeTypedId(incarnationId, "incarnation");
    // Copy once; nothing below touches the caller's object again.
    const observed = observedInput === null ? null : copyEvidence(observedInput);

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      let current;
      try {
        current = await incarnations.get(workspaceId, incarnationId);
      } catch (error: unknown) {
        if (error instanceof RecordQuarantinedError) return blocked("unknown", "incarnation record quarantined");
        throw error;
      }
      if (current.status === "absent") return blocked("unknown", "incarnation record absent");
      if (current.status === "quarantined") return blocked("unknown", "incarnation record quarantined");

      const recordedStatus = current.data.incarnationStatus;
      if (recordedStatus === "replaced") return present("replaced", "", workspaceId, incarnationId);
      const seen = classifyIncarnationEvidence(current.data.evidence, observed);
      const target: IncarnationStatus =
        recordedStatus === "unknown" && seen.status === "confirmed" ? "confirmed"
          : RANK[seen.status] > RANK[recordedStatus] ? seen.status : recordedStatus;
      if (target === recordedStatus) return present(target, current.data.statusReason ?? seen.reason, workspaceId, incarnationId);

      await detectorHooks?.beforeTransition?.();
      try {
        await incarnations.transition(workspaceId, incarnationId, target, { expectedGeneration: current.generation, reason: seen.reason });
        return present(target, seen.reason, workspaceId, incarnationId);
      } catch (error: unknown) {
        if (!(error instanceof RecordGenerationConflictError) && !(error instanceof IncarnationTransitionError)) throw error;
        // Lost a race: re-read and recompute against the newer posture.
      }
    }
    return blocked("unknown", "posture changed concurrently; not settled");
  }

  return {
    detect,
    async canAttachDurableState(workspaceId, incarnationId, observed) {
      return (await detect(workspaceId, incarnationId, observed)).durableAttachment === "allowed";
    },
  };
}
