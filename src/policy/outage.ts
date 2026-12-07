// ---------------------------------------------------------------------------
// Outage behavior (G10.7)
//
// When the daemon or classifier a hook depends on is down, answer one
// question: allow the native read or block it. off, advisory and balanced
// always fail open. strict and hook-lockdown follow a validated config and
// default to fail-open. A fail-closed block is made by the instrumented
// client hook, never by the OS. See docs/design/SURFACE_g10-7-outage-behavior.md.
// ---------------------------------------------------------------------------
import { z } from "zod";

export const OUTAGE_MODES = ["off", "advisory", "balanced", "strict", "hook-lockdown"] as const;
export type OutageMode = (typeof OUTAGE_MODES)[number];

export const OUTAGE_KINDS = ["daemon-unavailable", "protocol-incompatible", "classification-failed"] as const;
export type OutageKind = (typeof OUTAGE_KINDS)[number];

export const CONFIGURABLE_OUTAGE_MODES = ["strict", "hook-lockdown"] as const;
export type OutageBehavior = "fail-open" | "fail-closed";
const BEHAVIORS = ["fail-open", "fail-closed"] as const;

export interface OutageConfig {
  readonly strict?: OutageBehavior | undefined;
  readonly "hook-lockdown"?: OutageBehavior | undefined;
}

export interface OutageDecision {
  readonly layer: "outage";
  readonly mode: OutageMode;
  readonly kind: OutageKind;
  readonly behavior: OutageBehavior;
  readonly action: "allow" | "block";
  /** Always false: a block is made by an instrumented client hook, not the OS. */
  readonly osEnforced: false;
}

export interface OutageInput {
  readonly mode: OutageMode;
  readonly kind: OutageKind;
  readonly config?: OutageConfig | undefined;
}

const ConfigSchema = z.strictObject({
  strict: z.enum(BEHAVIORS).optional(),
  "hook-lockdown": z.enum(BEHAVIORS).optional(),
});

/** Copy caller config once as fresh plain data; reject inherited, accessor and unknown fields. */
function readConfig(config: unknown): OutageConfig {
  if (config === undefined) return {};
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new TypeError("outage config must be an object");
  }
  const proto: unknown = Object.getPrototypeOf(config);
  if (proto !== Object.prototype && proto !== null) throw new TypeError("outage config must be a plain object");
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(config)) {
    if (typeof key !== "string") throw new TypeError("outage config keys must be strings");
    const descriptor = Object.getOwnPropertyDescriptor(config, key);
    if (descriptor === undefined || !("value" in descriptor)) throw new TypeError("outage config must hold data fields");
    Object.defineProperty(copy, key, { value: descriptor.value, enumerable: true, writable: true, configurable: true });
  }
  return ConfigSchema.parse(copy);
}

export function resolveOutage(input: OutageInput): OutageDecision {
  const { mode, kind } = input;
  if (!OUTAGE_MODES.includes(mode)) throw new Error(`Unsupported outage mode: ${mode as string}`);
  if (!OUTAGE_KINDS.includes(kind)) throw new Error(`Unsupported outage kind: ${kind as string}`);
  const config = readConfig(input.config);
  let behavior: OutageBehavior = "fail-open";
  if (mode === "strict" || mode === "hook-lockdown") behavior = config[mode] ?? "fail-open";
  // off, advisory and balanced are not configurable: a config cannot make them block.
  return Object.freeze({
    layer: "outage",
    mode,
    kind,
    behavior,
    action: behavior === "fail-closed" ? "block" : "allow",
    osEnforced: false,
  } as const);
}

const DECISION_KEYS = ["layer", "mode", "kind", "behavior", "action", "osEnforced"];

/** Checked on the raw input, because parsing would copy inherited fields into own ones. */
const hasOwnShape = z.custom<unknown>(
  (value) => typeof value === "object" && value !== null && DECISION_KEYS.every((key) => Object.hasOwn(value, key)),
  "every field must be an own property",
);

export const OutageDecisionSchema = hasOwnShape.pipe(z
  .strictObject({
    layer: z.literal("outage"),
    mode: z.enum(OUTAGE_MODES),
    kind: z.enum(OUTAGE_KINDS),
    behavior: z.enum(BEHAVIORS),
    action: z.enum(["allow", "block"]),
    osEnforced: z.literal(false),
  })
  .refine((d) => (d.action === "block") === (d.behavior === "fail-closed"), "action must follow behavior")
  .refine(
    (d) => d.behavior === "fail-open" || d.mode === "strict" || d.mode === "hook-lockdown",
    "only strict and hook-lockdown can fail closed",
  ));
