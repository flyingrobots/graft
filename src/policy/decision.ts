// ---------------------------------------------------------------------------
// Shared policy-decision API (G10.1)
//
// Three separate layers answer one read question:
//   1. authorization safety  - non-negotiable; nothing below can override it
//   2. content governance    - the existing evaluatePolicy rules
//   3. hook guidance         - nudges; `balanced` blocks an outline that
//                              safe_read can serve instead, and `strict` also
//                              blocks content unless small or allowlisted
// ---------------------------------------------------------------------------
import { z } from "zod";
import { evaluatePolicy, STATIC_THRESHOLDS } from "./evaluate.js";
import type { GovernorDepth, PolicyResult } from "./types.js";

export const GUIDANCE_MODES = ["off", "advisory", "balanced", "strict"] as const;
export type GuidanceMode = (typeof GUIDANCE_MODES)[number];

export interface AuthorizeInput {
  readonly path: string;
  readonly authorizedRoots: readonly string[];
}

export interface AuthorizationDecision {
  readonly layer: "authorization";
  readonly outcome: "allow" | "deny";
  readonly reason: "AUTHORIZED" | "OUTSIDE_AUTHORIZED_ROOT" | "NOT_ABSOLUTE";
  readonly root: string | null;
  readonly relativePath: string | null;
}

export interface GuidanceDecision {
  readonly layer: "guidance";
  readonly mode: GuidanceMode;
  readonly action: "none" | "remind" | "block";
}

export interface ReadDecisionInput {
  readonly path: string;
  readonly cwd: string;
  readonly authorizedRoots: readonly string[];
  readonly lines: number;
  readonly bytes: number;
  readonly mode: GuidanceMode;
  readonly graftignorePatterns?: readonly string[] | undefined;
  readonly sessionDepth?: GovernorDepth | undefined;
  readonly budgetRemaining?: number | undefined;
  /** Strict-mode exemptions. Validated whenever given; only `strict` acts on them. */
  readonly strict?: StrictOptions | undefined;
}

export interface SmallFileThresholds {
  readonly lines: number;
  readonly bytes: number;
}

export interface StrictOptions {
  readonly smallFile?: SmallFileThresholds | undefined;
  readonly allowlist?: readonly string[] | undefined;
}

export interface StrictExemptions {
  readonly allowlisted?: boolean | undefined;
  readonly smallFile?: SmallFileThresholds | undefined;
}

export const DEFAULT_SMALL_FILE: SmallFileThresholds = Object.freeze({ lines: 50, bytes: 2048 });

export interface ReadDecision {
  readonly authorization: AuthorizationDecision;
  readonly governance: PolicyResult | null;
  readonly guidance: GuidanceDecision | null;
  readonly blockedBy: "authorization" | "governance" | "guidance" | null;
}

function deny(reason: AuthorizationDecision["reason"]): AuthorizationDecision {
  return Object.freeze({ layer: "authorization", outcome: "deny", reason, root: null, relativePath: null });
}

/** Lexically normalize an absolute POSIX path into segments; null if relative. */
function absoluteSegments(p: string): string[] | null {
  if (!p.startsWith("/")) return null;
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out;
}

/** Segment-aware containment: `/a/repo-evil` is not inside `/a/repo`. */
export function authorizeRead(input: AuthorizeInput): AuthorizationDecision {
  const target = absoluteSegments(input.path);
  if (target === null) return deny("NOT_ABSOLUTE");
  for (const rawRoot of input.authorizedRoots) {
    const root = absoluteSegments(rawRoot);
    if (root === null || target.length <= root.length) continue;
    if (!root.every((seg, i) => target[i] === seg)) continue;
    return Object.freeze({
      layer: "authorization",
      outcome: "allow",
      reason: "AUTHORIZED",
      root: "/" + root.join("/"),
      relativePath: target.slice(root.length).join("/"),
    } as const);
  }
  return deny("OUTSIDE_AUTHORIZED_ROOT");
}

function ownData(value: unknown, what: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${what} must be an object`);
  const own = Object.keys(value);
  if (own.some((k) => !keys.includes(k)) || Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(`${what} has an unknown field`);
  }
  const out: Record<string, unknown> = {};
  for (const k of own) out[k] = (value as Record<string, unknown>)[k];
  return out;
}

function checkedSmallFile(raw: unknown): SmallFileThresholds {
  const copy = ownData(raw, "smallFile", ["lines", "bytes"]);
  const { lines, bytes } = copy;
  if (!Number.isSafeInteger(lines) || !Number.isSafeInteger(bytes) || (lines as number) < 0 || (bytes as number) < 0) {
    throw new RangeError("smallFile lines and bytes must be non-negative safe integers");
  }
  if ((lines as number) > STATIC_THRESHOLDS.lines || (bytes as number) > STATIC_THRESHOLDS.bytes) {
    throw new RangeError("smallFile must not exceed the governance thresholds");
  }
  return Object.freeze({ lines: lines as number, bytes: bytes as number });
}

const EXTENSION_ENTRY = /^\.[^./\\\0]+(?:\.[^./\\\0]+)*$/u;

function checkedAllowlistEntry(entry: unknown): string {
  if (typeof entry !== "string" || entry === "" || /[\\\0]/u.test(entry) || entry.startsWith("/")) {
    throw new TypeError("allowlist entries must be non-empty relative POSIX paths");
  }
  if (entry.startsWith(".") && !entry.includes("/") && !EXTENSION_ENTRY.test(entry)) {
    throw new TypeError("allowlist extension entry is malformed");
  }
  if (entry.includes("/")) {
    const body = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    if (body.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
      throw new TypeError("allowlist path must be normalized");
    }
  } else if (entry === "." || entry === "..") {
    throw new TypeError("allowlist path must be normalized");
  }
  return entry;
}

function matchesAllowlist(relativePath: string, allowlist: readonly string[]): boolean {
  const base = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  return allowlist.some((entry) => {
    if (entry.endsWith("/")) return relativePath.startsWith(entry);
    if (entry.startsWith(".") && !entry.includes("/")) return base.length > entry.length && base.endsWith(entry);
    return relativePath === entry;
  });
}

export function guideRead(
  mode: GuidanceMode,
  governance: PolicyResult,
  exemptions: StrictExemptions = {},
): GuidanceDecision {
  if (!GUIDANCE_MODES.includes(mode)) {
    throw new Error(`Unsupported guidance mode: ${mode as string}`);
  }
  let action: GuidanceDecision["action"] = "none";
  if (mode !== "off" && governance.projection !== "content") {
    // An outline has a safe alternative (safe_read); a refusal is already blocked by governance.
    action = (mode === "balanced" || mode === "strict") && governance.projection === "outline" ? "block" : "remind";
  } else if (mode === "strict") {
    const small = checkedSmallFile(exemptions.smallFile ?? DEFAULT_SMALL_FILE);
    const isSmall = governance.actual.lines <= small.lines && governance.actual.bytes <= small.bytes;
    if (!isSmall && exemptions.allowlisted !== true) action = "block";
  }
  return Object.freeze({ layer: "guidance", mode, action });
}

export function decideRead(input: ReadDecisionInput): ReadDecision {
  if (!GUIDANCE_MODES.includes(input.mode)) {
    throw new Error(`Unsupported guidance mode: ${input.mode as string}`);
  }
  // Validated and copied once; the caller's objects are never read again.
  let smallFile: SmallFileThresholds | undefined;
  let allowlist: readonly string[] = [];
  if (input.strict !== undefined) {
    const raw = ownData(input.strict, "strict", ["smallFile", "allowlist"]);
    if (raw["smallFile"] !== undefined) smallFile = checkedSmallFile(raw["smallFile"]);
    if (raw["allowlist"] !== undefined) {
      if (!Array.isArray(raw["allowlist"])) throw new TypeError("allowlist must be an array");
      allowlist = Object.freeze(Array.from(raw["allowlist"] as unknown[], checkedAllowlistEntry));
    }
  }
  const authorization = authorizeRead({ path: input.path, authorizedRoots: input.authorizedRoots });
  if (authorization.outcome === "deny" || authorization.relativePath === null) {
    return Object.freeze({ authorization, governance: null, guidance: null, blockedBy: "authorization" });
  }
  const governance = evaluatePolicy(
    { path: authorization.relativePath, lines: input.lines, bytes: input.bytes },
    {
      graftignorePatterns: input.graftignorePatterns === undefined ? undefined : [...input.graftignorePatterns],
      sessionDepth: input.sessionDepth,
      budgetRemaining: input.budgetRemaining,
    },
  );
  const guidance = guideRead(input.mode, governance, {
    allowlisted: matchesAllowlist(authorization.relativePath, allowlist),
    smallFile,
  });
  return Object.freeze({
    authorization,
    governance,
    guidance,
    blockedBy: governance.projection === "refused" ? "governance" : guidance.action === "block" ? "guidance" : null,
  });
}

const Counts = z.strictObject({ lines: z.number(), bytes: z.number() });

export const ReadDecisionSchema = z.strictObject({
  authorization: z.strictObject({
    layer: z.literal("authorization"),
    outcome: z.enum(["allow", "deny"]),
    reason: z.enum(["AUTHORIZED", "OUTSIDE_AUTHORIZED_ROOT", "NOT_ABSOLUTE"]),
    root: z.string().nullable(),
    relativePath: z.string().nullable(),
  }),
  governance: z
    .strictObject({
      projection: z.enum(["content", "outline", "refused"]),
      reason: z.string(),
      reasonDetail: z.string().optional(),
      next: z.array(z.string()).optional(),
      thresholds: Counts,
      actual: Counts,
      sessionDepth: z.enum(["early", "mid", "late", "unknown"]).optional(),
    })
    .nullable(),
  guidance: z
    .strictObject({
      layer: z.literal("guidance"),
      mode: z.enum(GUIDANCE_MODES),
      action: z.enum(["none", "remind", "block"]),
    })
    .nullable(),
  blockedBy: z.enum(["authorization", "governance", "guidance"]).nullable(),
}).refine(
  (d) => (d.blockedBy === "guidance") === (d.guidance?.action === "block" && d.governance?.projection !== "refused"),
  "blockedBy guidance must match a blocking guidance action",
).refine(
  (d) => d.guidance?.action !== "block" || d.guidance.mode === "balanced" || d.guidance.mode === "strict",
  "a guidance block requires balanced or strict mode",
);
