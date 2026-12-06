// ---------------------------------------------------------------------------
// Receipt builder — attaches decision metadata to every tool response
// ---------------------------------------------------------------------------

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { MetricsSnapshot } from "./metrics.js";
import type { Tripwire } from "../session/types.js";
import type { JsonCodec } from "../ports/codec.js";
import type { WorkspaceRouteEvidence } from "./workspace-router-model.js";
import { attachMcpSchemaMeta, type McpToolName } from "../contracts/output-schemas.js";
import {
  burdenKindForTool,
  isNonReadBurdenKind,
  projectBurdenByKind,
  totalNonReadBytesReturned,
  type BurdenByKind,
  type BurdenKind,
} from "./burden.js";

export type McpToolResult = CallToolResult;

export interface ReceiptBudget {
  readonly total: number;
  readonly consumed: number;
  readonly remaining: number;
  readonly fraction: number;
}

export interface ReceiptCumulative {
  readonly reads: number;
  readonly outlines: number;
  readonly refusals: number;
  readonly cacheHits: number;
  readonly bytesReturned: number;
  readonly bytesAvoided: number;
  readonly nonReadBytesReturned: number;
  readonly burdenByKind: Readonly<BurdenByKind>;
}

export interface ReceiptBurden {
  readonly kind: BurdenKind;
  readonly nonRead: boolean;
}

export interface McpToolReceipt {
  readonly sessionId: string;
  readonly traceId: string;
  readonly seq: number;
  readonly ts: string;
  readonly tool: McpToolName;
  readonly projection: string;
  readonly reason: string;
  readonly latencyMs: number;
  readonly fileBytes: number | null;
  readonly returnedBytes: number;
  readonly burden: ReceiptBurden;
  readonly cumulative: ReceiptCumulative;
  readonly budget?: ReceiptBudget;
  readonly compressionRatio?: number | null;
  readonly workspace?: WorkspaceRouteEvidence | undefined;
}

/** Most trailing whitespace bytes the size stabilizer may add to make returnedBytes exact. */
export const MAX_RECEIPT_PAD_BYTES = 8;

export interface ReceiptDeps {
  readonly sessionId: string;
  readonly traceId: string;
  readonly seq: number;
  readonly latencyMs: number;
  readonly metrics: MetricsSnapshot;
  readonly tripwires: Tripwire[];
  readonly codec: JsonCodec;
  readonly budget?: ReceiptBudget | null;
  readonly workspaceRoute?: WorkspaceRouteEvidence | undefined;
}

/** Mutable draft used internally during the size-stabilization loop. */
interface ReceiptDraft {
  sessionId: string;
  traceId: string;
  seq: number;
  ts: string;
  tool: McpToolName;
  projection: string;
  reason: string;
  latencyMs: number;
  fileBytes: number | null;
  returnedBytes: number;
  burden: ReceiptBurden;
  cumulative: {
    reads: number;
    outlines: number;
    refusals: number;
    cacheHits: number;
    bytesReturned: number;
    bytesAvoided: number;
    nonReadBytesReturned: number;
    burdenByKind: Readonly<BurdenByKind>;
  };
  budget?: ReceiptBudget;
  compressionRatio?: number | null;
  workspace?: WorkspaceRouteEvidence;
}

function extractProjection(data: Record<string, unknown>): string {
  if (typeof data["projection"] === "string") return data["projection"];
  return "none";
}

function extractReason(data: Record<string, unknown>): string {
  if (typeof data["reason"] === "string") return data["reason"];
  return "none";
}

function extractFileBytes(data: Record<string, unknown>): number | null {
  const actual = data["actual"];
  if (actual !== null && typeof actual === "object" && "bytes" in actual) {
    const bytes = (actual as { bytes: unknown }).bytes;
    if (typeof bytes === "number") return bytes;
  }
  return null;
}

function freezeReceipt(draft: ReceiptDraft): McpToolReceipt {
  Object.freeze(draft.burden);
  Object.freeze(draft.cumulative);
  if (draft.workspace !== undefined) Object.freeze(draft.workspace);
  Object.freeze(draft);
  return draft as McpToolReceipt;
}

/**
 * Build a tool response with an attached receipt.
 * Returns the finalized MCP result and the byte count of the serialized text
 * so the caller can feed it back into cumulative metrics.
 */
export function buildReceiptResult(
  tool: McpToolName,
  data: Record<string, unknown>,
  deps: ReceiptDeps,
): { result: McpToolResult; textBytes: number; receipt: McpToolReceipt } {
  const burdenKind = burdenKindForTool(tool);

  const draft: ReceiptDraft = {
    sessionId: deps.sessionId,
    traceId: deps.traceId,
    seq: deps.seq,
    ts: new Date().toISOString(),
    tool,
    projection: extractProjection(data),
    reason: extractReason(data),
    latencyMs: deps.latencyMs,
    fileBytes: extractFileBytes(data),
    returnedBytes: 0,
    burden: {
      kind: burdenKind,
      nonRead: isNonReadBurdenKind(burdenKind),
    },
    cumulative: {
      reads: deps.metrics.reads,
      outlines: deps.metrics.outlines,
      refusals: deps.metrics.refusals,
      cacheHits: deps.metrics.cacheHits,
      bytesReturned: 0,
      bytesAvoided: deps.metrics.bytesAvoided,
      nonReadBytesReturned: totalNonReadBytesReturned(deps.metrics.burdenByKind),
      burdenByKind: deps.metrics.burdenByKind,
    },
    ...(deps.workspaceRoute !== undefined ? { workspace: { ...deps.workspaceRoute } } : {}),
  };

  if (deps.budget != null) {
    draft.budget = deps.budget;
  }

  const fullData: Record<string, unknown> & { tripwire?: Tripwire[] } = attachMcpSchemaMeta(tool, {
    ...data,
    ...(deps.workspaceRoute !== undefined ? { _workspace: { ...deps.workspaceRoute } } : {}),
    _receipt: draft,
  });
  if (deps.tripwires.length > 0) {
    fullData.tripwire = deps.tripwires;
  }

  // Stabilize self-referential size fields (use UTF-8 byte length, not char count).
  // The size fields feed back into the serialized length (digit counts, the
  // rounded compressionRatio), so the iteration can oscillate between two
  // values. Seek a true fixed point: n such that encoding with n yields n bytes.
  const applySize = (byteLen: number): string => {
    draft.returnedBytes = byteLen;
    const burdenByKind = projectBurdenByKind(deps.metrics.burdenByKind, tool, byteLen);
    draft.compressionRatio = draft.fileBytes !== null && draft.fileBytes > 0
      ? Math.round((byteLen / draft.fileBytes) * 1000) / 1000
      : null;
    draft.cumulative.bytesReturned = deps.metrics.bytesReturned + byteLen;
    draft.cumulative.nonReadBytesReturned = totalNonReadBytesReturned(burdenByKind);
    draft.cumulative.burdenByKind = burdenByKind;
    return deps.codec.encode(fullData);
  };
  let text = applySize(0);
  let size = Buffer.byteLength(text, "utf8");
  let settled = false;
  for (let i = 0; i < 5 && !settled; i++) {
    text = applySize(size);
    const next = Buffer.byteLength(text, "utf8");
    settled = next === size;
    size = next;
  }
  if (!settled) {
    // No fixed point exists (a digit-count change in compressionRatio shrinks
    // the output exactly when returnedBytes reaches the length). Take the
    // smallest n whose encoding fits in n bytes, within the pad bound, and
    // pad with trailing JSON whitespace so the response is exactly n bytes.
    for (let n = Math.max(0, size - 8); n <= size + 64; n++) {
      const candidate = applySize(n);
      const pad = n - Buffer.byteLength(candidate, "utf8");
      if (pad >= 0 && pad <= MAX_RECEIPT_PAD_BYTES) {
        text = candidate + " ".repeat(pad);
        settled = true;
        break;
      }
    }
  }
  if (!settled) {
    throw new Error("receipt returnedBytes did not stabilize: no self-consistent response size");
  }

  const receipt = freezeReceipt(draft);

  return {
    result: { content: [{ type: "text", text }] },
    textBytes: Buffer.byteLength(text, "utf8"),
    receipt,
  };
}
