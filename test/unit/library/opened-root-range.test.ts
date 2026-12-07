import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import { sha256Hex } from "../../../src/contracts/sha256.js";
import { OpenedRoot, type BeneathRootOpener } from "../../../src/operations/opened-resource.js";
import { isOpenedRootRangeResult, readRangeOpenedRoot } from "../../../src/operations/opened-root-range.js";

const codec = new CanonicalJsonCodec();
const supported = process.platform === "linux" || process.platform === "darwin";
const LINES = Array.from({ length: 300 }, (_, i) => `line ${String(i + 1)}`);
const SOURCE = `${LINES.join("\n")}\n`;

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
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g35-")));
  mkdirSync(join(scratch, "src"));
  writeFileSync(join(scratch, "src", "a.ts"), SOURCE);
});

afterEach(async () => {
  for (const dir of held.splice(0)) await dir.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!supported)("readRangeOpenedRoot", () => {
  it("returns the observed lines as plain data with a basis equal to the file digest", async () => {
    const result = await readRangeOpenedRoot(await rootOver(), "src/a.ts", { start: 2, end: 4 }, { codec });
    expect(result.projection).toBe("range");
    expect(result.stable).toBe(true);
    expect(result.source).toBe("current-snapshot");
    expect(result.content).toBe("line 2\nline 3\nline 4");
    expect([result.startLine, result.endLine]).toEqual([2, 4]);
    expect(result.truncated).toBe(false);
    expect(result.clipped).toBe(false);
    expect(result.basis).toEqual({ digest: `sha256:${sha256Hex(new TextEncoder().encode(SOURCE))}`, bytes: SOURCE.length });
    expect(isOpenedRootRangeResult(result)).toBe(true);
  });

  it("truncates at 250 lines and clips at end of file", async () => {
    const root = await rootOver();
    const big = await readRangeOpenedRoot(root, "src/a.ts", { start: 1, end: 300 }, { codec });
    expect(big.projection).toBe("range");
    expect([big.startLine, big.endLine, big.truncated]).toEqual([1, 250, true]);
    expect(big.reason).toBe("RANGE_EXCEEDED");
    expect(big.content.split("\n")).toHaveLength(250);
    const tail = await readRangeOpenedRoot(root, "src/a.ts", { start: 299, end: 400 }, { codec });
    expect(tail.clipped).toBe(true);
    expect(tail.endLine).toBe(301);
    expect(isOpenedRootRangeResult(tail)).toBe(true);
  });

  it("refuses invalid ranges before opening anything", async () => {
    let opened = 0;
    const root = await rootOver((real) => ({ openBeneath: (p) => { opened += 1; return real.openBeneath(p); } }));
    const ranges = [
      { start: 0, end: 3 }, { start: -1, end: 3 }, { start: 5, end: 4 }, { start: 1.5, end: 3 },
      { start: 1, end: Number.NaN }, { start: 1, end: Number.POSITIVE_INFINITY }, { start: 1, end: 2 ** 60 },
    ];
    for (const range of ranges) {
      const result = await readRangeOpenedRoot(root, "src/a.ts", range, { codec });
      expect({ range, projection: result.projection, reason: result.reason }).toEqual({ range, projection: "refused", reason: "INVALID_RANGE" });
      expect(result.basis).toBeNull();
      expect(isOpenedRootRangeResult(result)).toBe(true);
    }
    expect(opened).toBe(0);
  });

  it("refuses a range that starts past the last line, with no basis", async () => {
    const result = await readRangeOpenedRoot(await rootOver(), "src/a.ts", { start: 500, end: 510 }, { codec });
    expect(result.projection).toBe("refused");
    expect(result.reason).toBe("INVALID_RANGE");
    expect(result.basis).toBeNull();
    expect(result.content).toBe("");
  });

  it("reports a file rewritten between the two observations as unstable with no content and no basis", async () => {
    const root = await rootOver((real) => writerAfterFirstOpen(real, "src/a.ts", () => {
      writeFileSync(join(scratch, "src", "a.ts"), "replaced\n");
    }));
    const result = await readRangeOpenedRoot(root, "src/a.ts", { start: 1, end: 2 }, { codec });
    expect(result.projection).toBe("unstable");
    expect(result.stable).toBe(false);
    expect(result.content).toBe("");
    expect(result.startLine).toBeNull();
    expect(result.basis).toBeNull();
    expect(JSON.stringify(result)).not.toContain("line 1");
    expect(isOpenedRootRangeResult(result)).toBe(true);
  });

  it("reports a file removed between the two observations as unstable", async () => {
    const root = await rootOver((real) => writerAfterFirstOpen(real, "src/a.ts", () => {
      rmSync(join(scratch, "src", "a.ts"));
    }));
    const result = await readRangeOpenedRoot(root, "src/a.ts", { start: 1, end: 2 }, { codec });
    expect(result.projection).toBe("unstable");
    expect(result.basis).toBeNull();
  });

  it("refuses banned, non-UTF-8, and missing paths without a basis", async () => {
    writeFileSync(join(scratch, "image.png"), "x");
    writeFileSync(join(scratch, "bad.ts"), new Uint8Array([0x65, 0xff, 0xfe]));
    const root = await rootOver();
    const cases: [string, string, string][] = [
      ["image.png", "refused", "BINARY"],
      ["bad.ts", "refused", "INVALID_UTF8"],
      ["src/missing.ts", "error", "NOT_FOUND"],
      ["../escape.ts", "refused", "PATH_OUTSIDE_ROOT"],
    ];
    for (const [path, projection, reason] of cases) {
      const result = await readRangeOpenedRoot(root, path, { start: 1, end: 2 }, { codec });
      expect({ path, projection: result.projection, reason: result.reason }).toEqual({ path, projection, reason });
      expect(result.basis).toBeNull();
      expect(result.content).toBe("");
      expect(isOpenedRootRangeResult(result)).toBe(true);
    }
  });

  it("does not read the caller's range object after validation", async () => {
    let reads = 0;
    const range = { get start() { reads += 1; return 1; }, get end() { reads += 1; return 2; } };
    const result = await readRangeOpenedRoot(await rootOver(), "src/a.ts", range, { codec });
    expect(result.projection).toBe("range");
    expect(reads).toBe(2);
  });

  it("concurrency: ranges racing a rewriter are stable with a basis of a real file state, or unstable", async () => {
    const states = [SOURCE, "one\n", "two two\n"];
    const digests = new Set(states.map((s) => `sha256:${sha256Hex(new TextEncoder().encode(s))}`));
    const root = await rootOver();
    let turn = 0;
    const writing = (async () => {
      for (let i = 0; i < 30; i += 1) {
        writeFileSync(join(scratch, "src", "a.ts"), states[++turn % states.length] ?? SOURCE);
        await Promise.resolve();
      }
    })();
    const results = await Promise.all(Array.from({ length: 30 }, () => readRangeOpenedRoot(root, "src/a.ts", { start: 1, end: 1 }, { codec })));
    await writing;
    for (const result of results) {
      if (result.projection === "range") expect(digests.has(result.basis?.digest ?? "")).toBe(true);
      else expect(["unstable", "refused"]).toContain(result.projection);
    }
  });

  it("rejects unknown, inherited and non-string fields in the strict guard", async () => {
    const good = await readRangeOpenedRoot(await rootOver(), "src/a.ts", { start: 1, end: 2 }, { codec });
    const plain = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
    expect(isOpenedRootRangeResult(plain)).toBe(true);
    expect(isOpenedRootRangeResult({ ...plain, extra: 1 })).toBe(false);
    expect(isOpenedRootRangeResult(Object.create(plain) as unknown)).toBe(false);
    expect(isOpenedRootRangeResult({ ...plain, path: 5 })).toBe(false);
    expect(isOpenedRootRangeResult({ ...plain, resourceScope: { kind: "opened-root", rootId: 1 } })).toBe(false);
    expect(isOpenedRootRangeResult({ ...plain, basis: { digest: "x", bytes: 1, extra: true } })).toBe(false);
    expect(isOpenedRootRangeResult({ ...plain, stable: false })).toBe(false);
    expect(isOpenedRootRangeResult({ ...plain, startLine: null })).toBe(false);
  });
});
