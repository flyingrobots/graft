// ---------------------------------------------------------------------------
// Advisory-mode reminder throttle (G10.2)
//
// Wraps the G10.1 decision: an eligible `remind` is delivered once per
// (session, governance reason), up to a per-session cap. State is a durable
// record, so a restart keeps the limit. Nothing here blocks a read. See
// docs/design/SURFACE_g10-2-advisory-mode.md.
// ---------------------------------------------------------------------------
import * as crypto from "node:crypto";
import { z } from "zod";
import {
  createRecordStore,
  RecordGenerationConflictError,
  RecordQuarantinedError,
  type RecordStore,
} from "../mcp/record-store.js";
import { GUIDANCE_MODES, ReadDecisionSchema, type GuidanceMode, type ReadDecision } from "../policy/decision.js";

export const DEFAULT_MAX_REMINDERS_PER_SESSION = 5;
const MAX_ATTEMPTS = 8;

export const THROTTLE_CODES = [
  "FIRST_FOR_REASON",
  "ALREADY_REMINDED",
  "SESSION_CAP",
  "NOT_ELIGIBLE",
  "BLOCKING",
  "STATE_QUARANTINED",
  "STATE_UNAVAILABLE",
] as const;
export type ThrottleCode = (typeof THROTTLE_CODES)[number];

export interface ThrottledGuidance {
  readonly layer: "guidance";
  readonly mode: GuidanceMode;
  readonly action: "none" | "remind" | "block";
  readonly throttle: ThrottleCode;
}

export interface ThrottleInput {
  readonly decision: ReadDecision;
  readonly sessionId: string;
}

export interface AdvisoryThrottle {
  throttleGuidance(input: ThrottleInput): Promise<ThrottledGuidance>;
}

export interface AdvisoryThrottleOptions {
  readonly root: string;
  readonly maxPerSession?: number | undefined;
  /** Test seam: replaces the record store built from `root`. */
  readonly store?: RecordStore | undefined;
}

interface SessionState {
  readonly sessionId: string;
  readonly reminded: readonly string[];
  readonly total: number;
}

const STATE_KEYS = ["sessionId", "reminded", "total"];

function isSessionState(value: unknown): value is SessionState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== STATE_KEYS.length || !STATE_KEYS.every((k) => Object.hasOwn(value, k))) return false;
  const v = value as Record<string, unknown>;
  const reminded = v["reminded"];
  return (
    typeof v["sessionId"] === "string" &&
    Array.isArray(reminded) &&
    reminded.every((r) => typeof r === "string") &&
    new Set(reminded).size === reminded.length &&
    typeof v["total"] === "number" &&
    Number.isSafeInteger(v["total"]) &&
    v["total"] >= (reminded).length
  );
}

function result(mode: GuidanceMode, action: ThrottledGuidance["action"], throttle: ThrottleCode): ThrottledGuidance {
  return Object.freeze({ layer: "guidance", mode, action, throttle });
}

const GUIDANCE_KEYS = ["layer", "mode", "action", "throttle"];

/** Checked on the raw input, because parsing would copy inherited fields into own ones. */
const hasOwnShape = z.custom<unknown>(
  (value) =>
    typeof value === "object" && value !== null && GUIDANCE_KEYS.every((key) => Object.hasOwn(value, key)),
  "every field must be an own property",
);

export const ThrottledGuidanceSchema = hasOwnShape.pipe(
  z.strictObject({
    layer: z.literal("guidance"),
    mode: z.enum(GUIDANCE_MODES),
    action: z.enum(["none", "remind", "block"]),
    throttle: z.enum(THROTTLE_CODES),
  }).refine(
    (g) => (g.action === "block") === (g.throttle === "BLOCKING"),
    "block and BLOCKING go together",
  ),
);

function recordPath(sessionId: string): string {
  return `advisory/${crypto.createHash("sha256").update(sessionId).digest("hex")}.json`;
}

export function createAdvisoryThrottle(options: AdvisoryThrottleOptions): AdvisoryThrottle {
  const store = options.store ?? createRecordStore({ root: options.root });
  const cap = options.maxPerSession ?? DEFAULT_MAX_REMINDERS_PER_SESSION;
  if (!Number.isSafeInteger(cap) || cap < 0) throw new RangeError("maxPerSession must be a non-negative integer");

  return {
    async throttleGuidance(input) {
      const { sessionId } = input;
      if (typeof sessionId !== "string" || sessionId === "") {
        throw new TypeError("sessionId must be a non-empty string");
      }
      // Lone surrogates would hash to the same UTF-8 bytes as each other and share one record.
      if (/\p{Surrogate}/u.test(sessionId)) throw new TypeError("sessionId must be well-formed Unicode");
      const decision = ReadDecisionSchema.parse(input.decision);
      const guidance = decision.guidance;
      // A block is policy, not a reminder: never throttled, never state-dependent.
      // Defense in depth: off and advisory never block, whatever the decision claims.
      if (guidance?.action === "block" && guidance.mode !== "balanced" && guidance.mode !== "strict") {
        return result(guidance.mode, "none", "NOT_ELIGIBLE");
      }
      if (guidance?.action === "block") return result(guidance.mode, "block", "BLOCKING");
      const reason = decision.governance?.reason;
      if (guidance?.action !== "remind" || reason === undefined) {
        return result(guidance?.mode ?? "off", "none", "NOT_ELIGIBLE");
      }
      const mode = guidance.mode;
      const rel = recordPath(sessionId);
      const guard = (value: unknown): value is SessionState => isSessionState(value) && value.sessionId === sessionId;

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        try {
          const read = await store.read(rel, guard, { failClosedOnQuarantine: true });
          if (read.status === "quarantined") return result(mode, "none", "STATE_QUARANTINED");
          const generation = read.status === "ok" ? read.generation : 0;
          const state: SessionState = read.status === "ok" ? read.data : { sessionId, reminded: [], total: 0 };
          if (state.reminded.includes(reason)) return result(mode, "none", "ALREADY_REMINDED");
          if (state.total >= cap) return result(mode, "none", "SESSION_CAP");
          const next: SessionState = { sessionId, reminded: [...state.reminded, reason], total: state.total + 1 };
          await store.write(rel, next, { expectedGeneration: generation, failClosedOnQuarantine: true });
          return result(mode, "remind", "FIRST_FOR_REASON");
        } catch (error: unknown) {
          if (error instanceof RecordGenerationConflictError) continue;
          if (error instanceof RecordQuarantinedError) return result(mode, "none", "STATE_QUARANTINED");
          return result(mode, "none", "STATE_UNAVAILABLE");
        }
      }
      return result(mode, "none", "STATE_UNAVAILABLE");
    },
  };
}
