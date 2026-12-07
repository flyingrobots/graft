// ---------------------------------------------------------------------------
// Shared policy-decision API (G10.1)
//
// Three separate layers answer one read question:
//   1. authorization safety  - non-negotiable; nothing below can override it
//   2. content governance    - the existing evaluatePolicy rules
//   3. hook guidance         - nudges; only `balanced` can block, and only an
//                              outline that safe_read can serve instead
// ---------------------------------------------------------------------------
import { z } from "zod";
import { evaluatePolicy } from "./evaluate.js";
import type { GovernorDepth, PolicyResult } from "./types.js";

export const GUIDANCE_MODES = ["off", "advisory", "balanced"] as const;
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
}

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

export function guideRead(mode: GuidanceMode, governance: PolicyResult): GuidanceDecision {
  if (!GUIDANCE_MODES.includes(mode)) {
    throw new Error(`Unsupported guidance mode: ${mode as string}`);
  }
  let action: GuidanceDecision["action"] = "none";
  if (mode !== "off" && governance.projection !== "content") {
    // An outline has a safe alternative (safe_read); a refusal is already blocked by governance.
    action = mode === "balanced" && governance.projection === "outline" ? "block" : "remind";
  }
  return Object.freeze({ layer: "guidance", mode, action });
}

export function decideRead(input: ReadDecisionInput): ReadDecision {
  if (!GUIDANCE_MODES.includes(input.mode)) {
    throw new Error(`Unsupported guidance mode: ${input.mode as string}`);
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
  const guidance = guideRead(input.mode, governance);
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
  (d) => d.guidance?.action !== "block" || d.guidance.mode === "balanced",
  "a guidance block requires balanced mode",
);
