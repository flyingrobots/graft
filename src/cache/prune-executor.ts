// Adapts the G5.6 cache pruner to the G5.7 commit engine's executor contract.

import type { OperationExecutor } from "../mcp/operation-commit.js";
import type { CachePruner } from "./cache-prune.js";

export function createPruneExecutor(pruner: CachePruner): OperationExecutor {
  return {
    async commit({ plan, idempotencyKey }) {
      const out = await pruner.commit({ plan, idempotencyKey });
      if (out.status === "refused") {
        return { status: "refused", reason: out.reason, ...(out.detail === undefined ? {} : { detail: out.detail }) };
      }
      return {
        status: "committed",
        replayed: out.replayed,
        result: { status: out.status, deleted: [...out.deleted], failed: [...out.failed] },
      };
    },
    reconcile: () => pruner.reconcile(),
  };
}
