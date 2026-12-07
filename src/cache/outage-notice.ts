// ---------------------------------------------------------------------------
// Outage notice throttle (G10.7)
//
// A fail-open outage warns once per (session, kind), so a down daemon cannot
// produce a warning on every read. A fail-closed block is policy: it always
// notifies and never touches state. State is a durable per-session record.
// See docs/design/SURFACE_g10-7-outage-behavior.md.
// ---------------------------------------------------------------------------
import * as crypto from "node:crypto";
import { z } from "zod";
import {
  createRecordStore,
  RecordGenerationConflictError,
  RecordQuarantinedError,
  type RecordStore,
} from "../mcp/record-store.js";
import { OUTAGE_KINDS, OUTAGE_MODES, OutageDecisionSchema, type OutageDecision, type OutageKind, type OutageMode } from "../policy/outage.js";

const MAX_ATTEMPTS = 8;

export const OUTAGE_NOTICE_CODES = [
  "FIRST_FOR_KIND",
  "ALREADY_NOTICED",
  "BLOCKING",
  "STATE_QUARANTINED",
  "STATE_UNAVAILABLE",
] as const;
export type OutageNoticeCode = (typeof OUTAGE_NOTICE_CODES)[number];

export interface OutageNotice {
  readonly layer: "outage";
  readonly mode: OutageMode;
  readonly kind: OutageKind;
  readonly action: "allow" | "block";
  readonly notify: boolean;
  readonly throttle: OutageNoticeCode;
  readonly osEnforced: false;
}

export interface OutageNoticeInput {
  readonly decision: OutageDecision;
  readonly sessionId: string;
}

export interface OutageNoticeThrottle {
  noticeOutage(input: OutageNoticeInput): Promise<OutageNotice>;
}

export interface OutageNoticeOptions {
  readonly root: string;
  /** Test seam: replaces the record store built from `root`. */
  readonly store?: RecordStore | undefined;
}

interface NoticeState {
  readonly sessionId: string;
  readonly noticed: readonly OutageKind[];
}

function isNoticeState(value: unknown): value is NoticeState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "sessionId") || !Object.hasOwn(value, "noticed")) return false;
  const v = value as Record<string, unknown>;
  const noticed = v["noticed"];
  return (
    typeof v["sessionId"] === "string" &&
    Array.isArray(noticed) &&
    noticed.every((k) => typeof k === "string" && (OUTAGE_KINDS as readonly string[]).includes(k)) &&
    new Set(noticed).size === noticed.length
  );
}

function notice(d: { mode: OutageMode; kind: OutageKind; action: "allow" | "block" }, notify: boolean, throttle: OutageNoticeCode): OutageNotice {
  return Object.freeze({ layer: "outage", mode: d.mode, kind: d.kind, action: d.action, notify, throttle, osEnforced: false });
}

const NOTICE_KEYS = ["layer", "mode", "kind", "action", "notify", "throttle", "osEnforced"];

/** Checked on the raw output, because parsing would copy inherited fields into own ones. */
const hasOwnShape = z.custom<unknown>(
  (value) => typeof value === "object" && value !== null && NOTICE_KEYS.every((key) => Object.hasOwn(value, key)),
  "every field must be an own property",
);

export const OutageNoticeSchema = hasOwnShape.pipe(
  z
    .strictObject({
      layer: z.literal("outage"),
      mode: z.enum(OUTAGE_MODES),
      kind: z.enum(OUTAGE_KINDS),
      action: z.enum(["allow", "block"]),
      notify: z.boolean(),
      throttle: z.enum(OUTAGE_NOTICE_CODES),
      osEnforced: z.literal(false),
    })
    .refine((n) => (n.action === "block") === (n.throttle === "BLOCKING"), "block and BLOCKING go together")
    .refine((n) => n.action !== "block" || (n.mode === "strict" || n.mode === "hook-lockdown"), "only strict and hook-lockdown can block")
    .refine((n) => n.action !== "block" || n.notify, "a block always notifies")
    .refine((n) => n.action === "block" || n.notify === (n.throttle === "FIRST_FOR_KIND"), "only the first notice notifies"),
);

function recordPath(sessionId: string): string {
  return `outage/${crypto.createHash("sha256").update(sessionId).digest("hex")}.json`;
}

export function createOutageNoticeThrottle(options: OutageNoticeOptions): OutageNoticeThrottle {
  const store = options.store ?? createRecordStore({ root: options.root });
  return {
    async noticeOutage(input) {
      const { sessionId } = input;
      if (typeof sessionId !== "string" || sessionId === "") throw new TypeError("sessionId must be a non-empty string");
      if (/\p{Surrogate}/u.test(sessionId)) throw new TypeError("sessionId must be well-formed Unicode");
      const decision = OutageDecisionSchema.parse(input.decision);
      // A block is policy: always delivered, never state-dependent.
      if (decision.action === "block") return notice(decision, true, "BLOCKING");
      const { kind } = decision;
      const rel = recordPath(sessionId);
      const guard = (value: unknown): value is NoticeState => isNoticeState(value) && value.sessionId === sessionId;

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        try {
          const read = await store.read(rel, guard, { failClosedOnQuarantine: true });
          if (read.status === "quarantined") return notice(decision, false, "STATE_QUARANTINED");
          const generation = read.status === "ok" ? read.generation : 0;
          const noticed = read.status === "ok" ? read.data.noticed : [];
          if (noticed.includes(kind)) return notice(decision, false, "ALREADY_NOTICED");
          await store.write(rel, { sessionId, noticed: [...noticed, kind] }, { expectedGeneration: generation, failClosedOnQuarantine: true });
          return notice(decision, true, "FIRST_FOR_KIND");
        } catch (error: unknown) {
          if (error instanceof RecordGenerationConflictError) continue;
          if (error instanceof RecordQuarantinedError) return notice(decision, false, "STATE_QUARANTINED");
          return notice(decision, false, "STATE_UNAVAILABLE");
        }
      }
      return notice(decision, false, "STATE_UNAVAILABLE");
    },
  };
}
