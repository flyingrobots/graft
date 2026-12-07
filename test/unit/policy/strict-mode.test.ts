import { describe, expect, it } from "vitest";
import {
  decideRead,
  DEFAULT_SMALL_FILE,
  ReadDecisionSchema,
  type ReadDecisionInput,
} from "../../../src/policy/decision.js";

const ROOT = "/work/repo";

function input(over: Partial<ReadDecisionInput> = {}): ReadDecisionInput {
  return {
    path: `${ROOT}/src/a.ts`,
    cwd: ROOT,
    authorizedRoots: [ROOT],
    lines: 100,
    bytes: 4000,
    mode: "strict",
    ...over,
  };
}

const action = (over: Partial<ReadDecisionInput>) => decideRead(input(over)).guidance?.action;

describe("strict mode guidance", () => {
  it("blocks a content read that is neither small nor allowlisted", () => {
    const d = decideRead(input());
    expect(d.governance?.projection).toBe("content");
    expect(d.guidance?.action).toBe("block");
    expect(d.blockedBy).toBe("guidance");
    expect(ReadDecisionSchema.safeParse(d).success).toBe(true);
  });

  it("allows a clearly small read at the exact boundary and blocks one past it", () => {
    const { lines, bytes } = DEFAULT_SMALL_FILE;
    expect(action({ lines, bytes })).toBe("none");
    expect(action({ lines: lines + 1, bytes })).toBe("block");
    expect(action({ lines, bytes: bytes + 1 })).toBe("block");
  });

  it("honors custom small-file thresholds", () => {
    const strict = { smallFile: { lines: 10, bytes: 100 } };
    expect(action({ lines: 10, bytes: 100, strict })).toBe("none");
    expect(action({ lines: 11, bytes: 100, strict })).toBe("block");
  });

  it("allows allowlisted extension, directory and exact path only", () => {
    const strict = { allowlist: [".md", "docs/", "src/exact.ts"] };
    const at = (rel: string) => action({ path: `${ROOT}/${rel}`, strict });
    expect(at("notes/readme.md")).toBe("none");
    expect(at("docs/deep/x.ts")).toBe("none");
    expect(at("src/exact.ts")).toBe("none");
    expect(at("docs-evil/x.ts")).toBe("block");
    expect(at("src/exact.ts.bak")).toBe("block");
    expect(at("src/other.ts")).toBe("block");
    expect(at("a/.md")).toBe("block");
    expect(at("a/notmd")).toBe("block");
  });

  it("still blocks an outline even when the path is allowlisted", () => {
    const d = decideRead(input({ lines: 5000, strict: { allowlist: [".ts"] } }));
    expect(d.governance?.projection).toBe("outline");
    expect(d.blockedBy).toBe("guidance");
  });

  it("leaves a governance refusal to governance and only reminds", () => {
    const d = decideRead(input({ path: `${ROOT}/pnpm-lock.yaml` }));
    expect(d.guidance?.action).toBe("remind");
    expect(d.blockedBy).toBe("governance");
  });

  it("keeps authorization ahead of guidance", () => {
    const d = decideRead(input({ path: "/elsewhere/a.ts" }));
    expect(d.blockedBy).toBe("authorization");
    expect(d.guidance).toBeNull();
  });

  it("ignores exemptions outside strict", () => {
    for (const mode of ["off", "advisory", "balanced"] as const) {
      const d = decideRead(input({ mode, strict: { allowlist: [".ts"] } }));
      expect(d.guidance?.action).toBe("none");
      expect(d.blockedBy).toBeNull();
    }
  });

  it.each([
    [{ allowlist: [""] }],
    [{ allowlist: ["/abs"] }],
    [{ allowlist: ["a/../b"] }],
    [{ allowlist: ["a//b"] }],
    [{ allowlist: ["./a"] }],
    [{ allowlist: ["a\\b"] }],
    [{ allowlist: ["a\0b"] }],
    [{ allowlist: [".."] }],
    [{ allowlist: ["."] }],
    [{ allowlist: ["..md"] }],
    [{ allowlist: [5 as unknown as string] }],
    [{ allowlist: "docs/" as unknown as string[] }],
    [{ smallFile: { lines: -1, bytes: 1 } }],
    [{ smallFile: { lines: 1.5, bytes: 1 } }],
    [{ smallFile: { lines: 1, bytes: 1 << 20 } }],
    [{ smallFile: { lines: 151, bytes: 1 } }],
    [{ smallFile: { lines: 1 } as unknown as { lines: number; bytes: number } }],
    [{ smallFile: { lines: 1, bytes: 1, extra: 1 } as unknown as { lines: number; bytes: number } }],
    [{ extra: true } as never],
  ])("rejects invalid strict options %#", (strict) => {
    expect(() => decideRead(input({ strict }))).toThrow();
  });

  it("rejects inherited option fields", () => {
    const smallFile = Object.create({ lines: 1, bytes: 1 }) as { lines: number; bytes: number };
    expect(() => decideRead(input({ strict: { smallFile } }))).toThrow();
  });

  it("reads each caller field once and keeps no reference to caller data", () => {
    const allowlist = ["docs/"];
    let reads = 0;
    const strict = {
      get allowlist() {
        reads += 1;
        return allowlist;
      },
    };
    const first = decideRead(input({ path: `${ROOT}/docs/a.ts`, strict }));
    expect(reads).toBe(1);
    allowlist[0] = "src/";
    allowlist.push("x");
    expect(first.guidance?.action).toBe("none");
  });

  it("schema rejects a block under advisory", () => {
    const d = decideRead(input());
    const forged = { ...d, guidance: { ...d.guidance, mode: "advisory" } };
    expect(ReadDecisionSchema.safeParse(forged).success).toBe(false);
  });
});
