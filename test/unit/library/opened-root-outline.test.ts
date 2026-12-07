import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import { sha256Hex } from "../../../src/contracts/sha256.js";
import { OpenedRoot, type BeneathRootOpener } from "../../../src/operations/opened-resource.js";
import { isOpenedRootOutlineResult, outlineOpenedRoot } from "../../../src/operations/opened-root-outline.js";

const codec = new CanonicalJsonCodec();
const supported = process.platform === "linux" || process.platform === "darwin";
const SOURCE = "export function alpha(x: number): number { return x; }\nexport class Beta { run(): void {} }\n";

let scratch: string;
const held: HeldDirectory[] = [];

async function rootOver(wrap?: (real: BeneathRootOpener) => BeneathRootOpener): Promise<OpenedRoot> {
  const directory = await openRootDirectory(scratch);
  held.push(directory);
  return new OpenedRoot("root_1", wrap === undefined ? directory.opener : wrap(directory.opener));
}

/** Runs `between` after the first open of `path` returns, modelling a writer between the two observations. */
function writerAfterFirstOpen(real: BeneathRootOpener, path: string, between: () => void): BeneathRootOpener {
  let opens = 0;
  return {
    async openBeneath(p) {
      const bytes = await real.openBeneath(p);
      if (p === path && ++opens === 1) between();
      return bytes;
    },
  };
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g36-")));
  mkdirSync(join(scratch, "src"));
  writeFileSync(join(scratch, "src", "a.ts"), SOURCE);
});

afterEach(async () => {
  for (const dir of held.splice(0)) await dir.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!supported)("outlineOpenedRoot", () => {
  it("outlines the observed bytes as plain data with a basis equal to the file digest", async () => {
    const result = await outlineOpenedRoot(await rootOver(), "src/a.ts", { codec });
    expect(result.projection).toBe("outline");
    expect(result.stable).toBe(true);
    expect(result.source).toBe("current-snapshot");
    expect(result.outline.map((n) => n.name)).toEqual(["alpha", "Beta"]);
    expect(result.jumpTable.map((j) => j.symbol)).toContain("alpha");
    expect(result.basis).toEqual({ digest: `sha256:${sha256Hex(new TextEncoder().encode(SOURCE))}`, bytes: SOURCE.length });
    expect(Object.getPrototypeOf(result.outline[0])).toBe(Object.prototype);
    expect(isOpenedRootOutlineResult(result)).toBe(true);
  });

  it("reports a file rewritten between the two observations as unstable with no symbols and no basis", async () => {
    const root = await rootOver((real) => writerAfterFirstOpen(real, "src/a.ts", () => {
      writeFileSync(join(scratch, "src", "a.ts"), "export const replaced = 1;\n");
    }));
    const result = await outlineOpenedRoot(root, "src/a.ts", { codec });
    expect(result.projection).toBe("unstable");
    expect(result.stable).toBe(false);
    expect(result.outline).toEqual([]);
    expect(result.basis).toBeNull();
    expect(JSON.stringify(result)).not.toContain("alpha");
    expect(isOpenedRootOutlineResult(result)).toBe(true);
  });

  it("reports a file removed between the two observations as unstable", async () => {
    const root = await rootOver((real) => writerAfterFirstOpen(real, "src/a.ts", () => {
      rmSync(join(scratch, "src", "a.ts"));
    }));
    const result = await outlineOpenedRoot(root, "src/a.ts", { codec });
    expect(result.projection).toBe("unstable");
    expect(result.basis).toBeNull();
  });

  it("refuses banned, non-UTF-8, unsupported and missing paths without a basis", async () => {
    writeFileSync(join(scratch, "image.png"), "x");
    writeFileSync(join(scratch, "bad.ts"), new Uint8Array([0x65, 0xff, 0xfe]));
    writeFileSync(join(scratch, "data.unknownext"), "hello\n");
    const root = await rootOver();
    const cases: [string, string, string][] = [
      ["image.png", "refused", "BINARY"],
      ["bad.ts", "refused", "INVALID_UTF8"],
      ["data.unknownext", "refused", "UNSUPPORTED_LANGUAGE"],
      ["src/missing.ts", "error", "NOT_FOUND"],
      ["../escape.ts", "refused", "PATH_OUTSIDE_ROOT"],
    ];
    for (const [path, projection, reason] of cases) {
      const result = await outlineOpenedRoot(root, path, { codec });
      expect({ path, projection: result.projection, reason: result.reason }).toEqual({ path, projection, reason });
      expect(result.basis).toBeNull();
      expect(result.outline).toEqual([]);
      expect(isOpenedRootOutlineResult(result)).toBe(true);
    }
  });

  it("concurrency: outlines racing a rewriter are stable with a basis of a real file state, or unstable", async () => {
    const states = [SOURCE, "export const one = 1;\n", "export const two = 22;\n"];
    const digests = new Set(states.map((s) => `sha256:${sha256Hex(new TextEncoder().encode(s))}`));
    const root = await rootOver();
    let turn = 0;
    const writing = (async () => {
      for (let i = 0; i < 30; i += 1) {
        writeFileSync(join(scratch, "src", "a.ts"), states[++turn % states.length] ?? SOURCE);
        await Promise.resolve();
      }
    })();
    const results = await Promise.all(Array.from({ length: 30 }, () => outlineOpenedRoot(root, "src/a.ts", { codec })));
    await writing;
    for (const result of results) {
      if (result.projection === "outline") expect(digests.has(result.basis?.digest ?? "")).toBe(true);
      else expect(["unstable", "refused"]).toContain(result.projection);
    }
  });

  it("rejects unknown, inherited and non-string fields in the strict guard", async () => {
    const good = await outlineOpenedRoot(await rootOver(), "src/a.ts", { codec });
    const plain = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
    expect(isOpenedRootOutlineResult(plain)).toBe(true);
    expect(isOpenedRootOutlineResult({ ...plain, extra: 1 })).toBe(false);
    expect(isOpenedRootOutlineResult(Object.create(plain) as unknown)).toBe(false);
    expect(isOpenedRootOutlineResult({ ...plain, path: 5 })).toBe(false);
    expect(isOpenedRootOutlineResult({ ...plain, resourceScope: { kind: "opened-root", rootId: 1 } })).toBe(false);
    const nested = JSON.parse(JSON.stringify(good)) as { outline: Record<string, unknown>[] };
    nested.outline[0] = { ...nested.outline[0], leaked: "x" };
    expect(isOpenedRootOutlineResult(nested)).toBe(false);
    expect(isOpenedRootOutlineResult({ ...plain, stable: false })).toBe(false);
  });
});
