import { describe, it, expect } from "vitest";
import {
  authorizeRead,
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
    mode: "advisory",
    ...over,
  };
}

describe("policy decision: authorization layer", () => {
  it("allows a path under cwd and names the matching root", () => {
    const r = authorizeRead({ path: "/work/repo/src/a.ts", authorizedRoots: [CWD] });
    expect(r.outcome).toBe("allow");
    expect(r.root).toBe(CWD);
    expect(r.relativePath).toBe("src/a.ts");
  });

  it("denies a path outside every root instead of skipping classification", () => {
    const r = authorizeRead({ path: "/work/other/x.ts", authorizedRoots: [CWD] });
    expect(r.outcome).toBe("deny");
    expect(r.reason).toBe("OUTSIDE_AUTHORIZED_ROOT");
    expect(r.root).toBeNull();
  });

  it("denies .. traversal that normalizes outside the root", () => {
    const r = authorizeRead({ path: "/work/repo/../secret/k.ts", authorizedRoots: [CWD] });
    expect(r.outcome).toBe("deny");
  });

  it("does not treat a sibling with a shared name prefix as inside the root", () => {
    const r = authorizeRead({ path: "/work/repo-evil/a.ts", authorizedRoots: [CWD] });
    expect(r.outcome).toBe("deny");
  });

  it("denies the root directory itself (a read target must be inside it)", () => {
    expect(authorizeRead({ path: CWD, authorizedRoots: [CWD] }).outcome).toBe("deny");
    expect(authorizeRead({ path: CWD + "/", authorizedRoots: [CWD] }).outcome).toBe("deny");
  });

  it("allows a path outside cwd under another authorized root", () => {
    const r = authorizeRead({
      path: "/work/sibling/lib/b.ts",
      authorizedRoots: [CWD, "/work/sibling"],
    });
    expect(r.outcome).toBe("allow");
    expect(r.root).toBe("/work/sibling");
    expect(r.relativePath).toBe("lib/b.ts");
  });

  it("denies a relative path and an empty root list (unknown never authorizes)", () => {
    expect(authorizeRead({ path: "src/a.ts", authorizedRoots: [CWD] }).outcome).toBe("deny");
    expect(authorizeRead({ path: "/work/repo/a.ts", authorizedRoots: [] }).outcome).toBe("deny");
  });
});

describe("policy decision: composition", () => {
  it("passes an authorized small file with no block", () => {
    const d = decideRead(input());
    expect(d.blockedBy).toBeNull();
    expect(d.authorization.outcome).toBe("allow");
    expect(d.governance?.projection).toBe("content");
  });

  it("does not evaluate governance when authorization denies", () => {
    const d = decideRead(input({ path: "/work/other/big.ts", lines: 9999, bytes: 999999 }));
    expect(d.blockedBy).toBe("authorization");
    expect(d.governance).toBeNull();
    expect(d.guidance).toBeNull();
  });

  it("blocks on governance refusal and matches evaluatePolicy for the same file", () => {
    const d = decideRead(input({ path: "/work/repo/pnpm-lock.yaml" }));
    expect(d.blockedBy).toBe("governance");
    const direct = evaluatePolicy({ path: "pnpm-lock.yaml", lines: 10, bytes: 200 });
    expect(d.governance?.reason).toBe(direct.reason);
  });

  it("an outline projection is not a block", () => {
    const d = decideRead(input({ lines: 5000, bytes: 90000 }));
    expect(d.governance?.projection).toBe("outline");
    expect(d.blockedBy).toBeNull();
  });

  it("applies the graftignore patterns to the relative path under the matched root", () => {
    const d = decideRead(
      input({ path: "/work/sibling/gen/x.ts", authorizedRoots: [CWD, "/work/sibling"], graftignorePatterns: ["gen/**"] }),
    );
    expect(d.blockedBy).toBe("governance");
    expect(d.governance?.reason).toBe("GRAFTIGNORE");
  });
});

describe("policy decision: guidance layer", () => {
  const outline = evaluatePolicy({ path: "a.ts", lines: 5000, bytes: 90000 });
  const refused = evaluatePolicy({ path: "a.png", lines: 1, bytes: 1 });
  const content = evaluatePolicy({ path: "a.ts", lines: 1, bytes: 1 });

  it("off never reminds", () => {
    for (const g of [outline, refused, content]) {
      expect(guideRead("off", g).action).toBe("none");
    }
  });

  it("advisory reminds only when governance projected an outline or refusal", () => {
    expect(guideRead("advisory", outline).action).toBe("remind");
    expect(guideRead("advisory", refused).action).toBe("remind");
    expect(guideRead("advisory", content).action).toBe("none");
  });

  it("guidance never changes blockedBy: advisory on an outline stays unblocked", () => {
    const d = decideRead(input({ lines: 5000, bytes: 90000, mode: "advisory" }));
    expect(d.guidance?.action).toBe("remind");
    expect(d.blockedBy).toBeNull();
  });

  it("guidance cannot lift a governance block", () => {
    const off = decideRead(input({ path: "/work/repo/.env", mode: "off" }));
    const adv = decideRead(input({ path: "/work/repo/.env", mode: "advisory" }));
    expect(off.blockedBy).toBe("governance");
    expect(adv.blockedBy).toBe("governance");
  });

  it("rejects a mode this slice does not implement rather than defaulting", () => {
    expect(() =>
      decideRead(input({ mode: "hook-lockdown" as unknown as "off" })),
    ).toThrow();
  });
});

describe("policy decision: output shape and concurrency", () => {
  it("every decision parses against the strict schema", () => {
    for (const i of [input(), input({ path: "/work/x/y.ts" }), input({ path: "/work/repo/a.png" })]) {
      expect(ReadDecisionSchema.safeParse(JSON.parse(JSON.stringify(decideRead(i)))).success).toBe(true);
    }
  });

  it("the schema rejects unknown fields at the top and in each layer", () => {
    const base = JSON.parse(JSON.stringify(decideRead(input({ lines: 5000, bytes: 90000 })))) as Record<string, unknown>;
    expect(ReadDecisionSchema.safeParse(base).success).toBe(true);
    expect(ReadDecisionSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    for (const layer of ["authorization", "governance", "guidance"]) {
      const mutated = { ...base, [layer]: { ...(base[layer] as object), extra: 1 } };
      expect(ReadDecisionSchema.safeParse(mutated).success, layer).toBe(false);
    }
  });

  it("decisions are frozen", () => {
    const d = decideRead(input());
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.authorization)).toBe(true);
    expect(Object.isFrozen(d.guidance)).toBe(true);
  });

  it("does not mutate caller-supplied roots or patterns", () => {
    const roots = [CWD];
    const patterns = ["gen/**"];
    decideRead(input({ authorizedRoots: roots, graftignorePatterns: patterns }));
    expect(roots).toEqual([CWD]);
    expect(patterns).toEqual(["gen/**"]);
  });

  it("concurrent mixed calls each return their own deterministic decision", async () => {
    const inputs = Array.from({ length: 200 }, (_, n) => {
      const kind = n % 4;
      if (kind === 0) return input();
      if (kind === 1) return input({ path: "/work/other/z.ts" });
      if (kind === 2) return input({ path: "/work/repo/yarn.lock" });
      return input({ lines: 5000, bytes: 90000 });
    });
    const expected = ["null", "authorization", "governance", "null"];
    const results = await Promise.all(
      inputs.map(async (i) => {
        await Promise.resolve();
        return decideRead(i);
      }),
    );
    results.forEach((d, n) => {
      expect(String(d.blockedBy)).toBe(expected[n % 4]);
      expect(d).toEqual(decideRead(inputs[n]!));
    });
  });
});
