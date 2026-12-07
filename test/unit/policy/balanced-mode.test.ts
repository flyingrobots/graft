import { describe, expect, it } from "vitest";
import {
  decideRead,
  guideRead,
  ReadDecisionSchema,
  type ReadDecisionInput,
} from "../../../src/policy/decision.js";
import { evaluatePolicy } from "../../../src/policy/evaluate.js";

const CWD = "/work/repo";

function input(over: Partial<ReadDecisionInput> = {}): ReadDecisionInput {
  return {
    path: "/work/repo/src/a.ts",
    cwd: CWD,
    authorizedRoots: [CWD],
    lines: 10,
    bytes: 200,
    mode: "balanced",
    ...over,
  };
}

describe("balanced mode guidance", () => {
  it("blocks every outline reason because safe_read has an alternative", () => {
    const byLines = decideRead(input({ lines: 5000, bytes: 100 }));
    const bySession = decideRead(input({ lines: 10, bytes: 15000, sessionDepth: "late" }));
    const byBudget = decideRead(input({ lines: 10, bytes: 2000, budgetRemaining: 10_000 }));
    expect([byLines, bySession, byBudget].map((d) => d.governance?.reason)).toEqual([
      "OUTLINE",
      "SESSION_CAP",
      "BUDGET_CAP",
    ]);
    for (const d of [byLines, bySession, byBudget]) {
      expect(d.guidance?.action).toBe("block");
      expect(d.blockedBy).toBe("guidance");
      expect(ReadDecisionSchema.safeParse(d).success).toBe(true);
    }
  });

  it("does not block a cheap read", () => {
    const d = decideRead(input());
    expect(d.guidance?.action).toBe("none");
    expect(d.blockedBy).toBeNull();
  });

  it("leaves a governance refusal to governance and only reminds", () => {
    const d = decideRead(input({ path: "/work/repo/pnpm-lock.yaml" }));
    expect(d.guidance?.action).toBe("remind");
    expect(d.blockedBy).toBe("governance");
  });

  it("keeps authorization ahead of guidance", () => {
    const d = decideRead(input({ path: "/elsewhere/big.ts", lines: 5000 }));
    expect(d.blockedBy).toBe("authorization");
    expect(d.guidance).toBeNull();
  });

  it("never blocks in off or advisory on the same expensive read", () => {
    for (const mode of ["off", "advisory"] as const) {
      const d = decideRead(input({ mode, lines: 5000 }));
      expect(d.guidance?.action).not.toBe("block");
      expect(d.blockedBy).toBeNull();
    }
  });

  it("guideRead blocks only the outline projection", () => {
    const outline = evaluatePolicy({ path: "a.ts", lines: 9999, bytes: 1 });
    const content = evaluatePolicy({ path: "a.ts", lines: 1, bytes: 1 });
    const refused = evaluatePolicy({ path: "yarn.lock", lines: 1, bytes: 1 });
    expect(guideRead("balanced", outline).action).toBe("block");
    expect(guideRead("balanced", content).action).toBe("none");
    expect(guideRead("balanced", refused).action).toBe("remind");
  });

  it("rejects a decision that blocks by guidance without a blocking guidance action", () => {
    const d = JSON.parse(JSON.stringify(decideRead(input({ lines: 5000 })))) as {
      guidance: { action: string };
    };
    d.guidance.action = "remind";
    expect(ReadDecisionSchema.safeParse(d).success).toBe(false);
  });

  it.each(["off", "advisory"] as const)("rejects a hand-built guidance block in %s mode", (mode) => {
    const d = JSON.parse(JSON.stringify(decideRead(input({ lines: 5000 })))) as {
      guidance: { mode: string };
    };
    d.guidance.mode = mode;
    expect(d.guidance).toMatchObject({ action: "block" });
    expect(ReadDecisionSchema.safeParse(d).success).toBe(false);
  });

  it("keeps authorization blocks valid in every mode", () => {
    for (const mode of ["off", "advisory", "balanced"] as const) {
      const d = decideRead(input({ mode, path: "relative/a.ts" }));
      expect(d.blockedBy).toBe("authorization");
      expect(ReadDecisionSchema.safeParse(d).success).toBe(true);
    }
  });

  it("returns frozen results", () => {
    const d = decideRead(input({ lines: 5000 }));
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.guidance)).toBe(true);
  });
});
