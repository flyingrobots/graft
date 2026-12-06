import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import { OpenedRoot, type BeneathRootOpener } from "../../../src/operations/opened-resource.js";
import { isOpenedRootMapResult, mapOpenedRoot } from "../../../src/operations/opened-root-map.js";

const codec = new CanonicalJsonCodec();
const supported = process.platform === "linux" || process.platform === "darwin";

let scratch: string;
let tree: string;
const held: HeldDirectory[] = [];

async function rootOver(dir: string, wrap?: (real: BeneathRootOpener) => BeneathRootOpener): Promise<OpenedRoot> {
  const directory = await openRootDirectory(dir);
  held.push(directory);
  return new OpenedRoot("root_1", wrap === undefined ? directory.opener : wrap(directory.opener));
}

/** Runs `onList` after the nth listing of a directory, modelling a writer between the walk and the re-check. */
function seam(real: BeneathRootOpener, dir: string, nth: number, onList: () => void): BeneathRootOpener {
  let calls = 0;
  return {
    openBeneath: (path) => real.openBeneath(path),
    async listBeneath(path) {
      const listing = await real.listBeneath!(path);
      if (path === dir && ++calls === nth) onList();
      return listing;
    },
  };
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g37-")));
  tree = join(scratch, "tree");
  mkdirSync(join(tree, "src", "deep"), { recursive: true });
  writeFileSync(join(tree, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(tree, "src", "b.ts"), "export const b = 2;\n");
  writeFileSync(join(tree, "src", "deep", "c.ts"), "export const c = 3;\n");
  writeFileSync(join(tree, "README.md"), "# readme\n");
});

afterEach(async () => {
  for (const dir of held.splice(0)) await dir.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!supported)("mapOpenedRoot", () => {
  it("maps a tree in sorted order, reads each file once, and is stable with a watermark per directory", async () => {
    const root = await rootOver(tree);
    const map = await mapOpenedRoot(root, "", { codec });
    expect(map.refusal).toBeNull();
    expect(map.source).toBe("current-snapshot");
    expect(map.stable).toBe(true);
    expect(map.truncated).toBeNull();
    expect(map.files.map((f) => f.path)).toEqual(["README.md", "src/a.ts", "src/b.ts", "src/deep/c.ts"]);
    expect(map.files.find((f) => f.path === "src/a.ts")?.read.content).toBe("export const a = 1;\n");
    expect(map.files.every((f) => f.basis !== null)).toBe(true);
    expect(map.directories.map((d) => d.path)).toEqual(["", "src", "src/deep"]);
    expect(isOpenedRootMapResult(map)).toBe(true);
    expect(JSON.stringify(map)).not.toContain(scratch);
  });

  it("the watermark is equal for an unchanged tree and differs when a file is added", async () => {
    const root = await rootOver(tree);
    const one = await mapOpenedRoot(root, "src", { codec });
    const two = await mapOpenedRoot(root, "src", { codec });
    expect(two.watermark).toBe(one.watermark);
    writeFileSync(join(tree, "src", "new.ts"), "export const n = 0;\n");
    const three = await mapOpenedRoot(root, "src", { codec });
    expect(three.watermark).not.toBe(one.watermark);
    expect(three.files.map((f) => f.path)).toContain("src/new.ts");
  });

  it("lists symlinks and special entries as skipped and never reads them", async () => {
    writeFileSync(join(scratch, "secret.txt"), "SECRET");
    symlinkSync(join(scratch, "secret.txt"), join(tree, "src", "link.ts"));
    symlinkSync(scratch, join(tree, "src", "outside"));
    const map = await mapOpenedRoot(await rootOver(tree), "src", { codec });
    expect(map.files.map((f) => f.path)).not.toContain("src/link.ts");
    expect(map.skipped).toEqual(expect.arrayContaining([
      { path: "src/link.ts", reason: "not-regular" },
      { path: "src/outside", reason: "not-regular" },
    ]));
    expect(JSON.stringify(map)).not.toContain("SECRET");
    expect(map.directories.map((d) => d.path)).toEqual(["src", "src/deep"]);
  });

  it("truncates at the file bound and the depth bound and says which", async () => {
    const root = await rootOver(tree);
    const files = await mapOpenedRoot(root, "", { codec }, { maxFiles: 2 });
    expect(files.files).toHaveLength(2);
    expect(files.truncated).toBe("files");
    const depth = await mapOpenedRoot(root, "", { codec }, { maxDepth: 1 });
    expect(depth.truncated).toBe("depth");
    expect(depth.files.map((f) => f.path)).not.toContain("src/deep/c.ts");
    const entries = await mapOpenedRoot(root, "", { codec }, { maxEntries: 3 });
    expect(entries.truncated).toBe("entries");
  });

  it("reports a directory that changed between the walk and the re-check as unstable", async () => {
    const root = await rootOver(tree, (real) => seam(real, "src", 1, () => {
      writeFileSync(join(tree, "src", "late.ts"), "export const late = 1;\n");
    }));
    const map = await mapOpenedRoot(root, "", { codec });
    expect(map.stable).toBe(false);
    expect(map.unstable).toEqual(["src"]);
    expect(map.files.map((f) => f.path)).not.toContain("src/late.ts");
  });

  it("reports a replaced directory with identical names as unstable", async () => {
    const root = await rootOver(tree, (real) => seam(real, "src/deep", 1, () => {
      renameSync(join(tree, "src", "deep"), join(scratch, "deep.old"));
      mkdirSync(join(tree, "src", "deep"));
      writeFileSync(join(tree, "src", "deep", "c.ts"), "export const c = 3;\n");
    }));
    const map = await mapOpenedRoot(root, "", { codec });
    expect(map.stable).toBe(false);
    expect(map.unstable).toEqual(["src/deep"]);
  });

  it("stays stable when a file's content changes but the directory does not", async () => {
    const root = await rootOver(tree, (real) => seam(real, "src", 1, () => {
      writeFileSync(join(tree, "src", "a.ts"), "export const a = 99;\n");
    }));
    const map = await mapOpenedRoot(root, "src", { codec });
    expect(map.stable).toBe(true);
  });

  it("refuses without listing when the opener cannot enumerate, and for a missing or escaping directory", async () => {
    const bare = new OpenedRoot("root_1", { openBeneath: () => Promise.reject(new Error("unused")) });
    const unsupported = await mapOpenedRoot(bare, "src", { codec });
    expect(unsupported.refusal).toBe("TRAVERSAL_UNSUPPORTED");
    expect(unsupported.files).toEqual([]);
    expect(isOpenedRootMapResult(unsupported)).toBe(true);

    const root = await rootOver(tree);
    expect((await mapOpenedRoot(root, "nope", { codec })).refusal).toBe("NOT_FOUND");
    expect((await mapOpenedRoot(root, "../x", { codec })).refusal).toBe("PATH_OUTSIDE_ROOT");
    expect((await mapOpenedRoot(root, "README.md", { codec })).refusal).toBe("NOT_FOUND");
    symlinkSync(scratch, join(tree, "linkdir"));
    expect((await mapOpenedRoot(root, "linkdir", { codec })).refusal).toBe("SYMLINK_REFUSED");
  });

  it("concurrency: maps racing a file toggler return a stable view equal to a real state, or unstable", async () => {
    const stateOf = async (): Promise<string> => (await mapOpenedRoot(await rootOver(tree), "src", { codec })).directories[0]!.watermark;
    const without = await stateOf();
    writeFileSync(join(tree, "src", "x.ts"), "export const x = 1;\n");
    const withX = await stateOf();
    rmSync(join(tree, "src", "x.ts"));
    expect(withX).not.toBe(without);

    let toggles = 0;
    const root = await rootOver(tree, (real) => ({
      async openBeneath(path) {
        const bytes = await real.openBeneath(path);
        if (++toggles % 2 === 1) writeFileSync(join(tree, "src", "x.ts"), "export const x = 1;\n");
        else rmSync(join(tree, "src", "x.ts"), { force: true });
        return bytes;
      },
      listBeneath: (path) => real.listBeneath!(path),
    }));
    const maps = await Promise.all(Array.from({ length: 20 }, () => mapOpenedRoot(root, "src", { codec })));
    for (const map of maps) {
      expect(map.refusal).toBeNull();
      const names = map.files.map((f) => f.path);
      if (map.stable) {
        const has = names.includes("src/x.ts");
        expect(map.directories[0]!.watermark).toBe(has ? withX : without);
      } else {
        expect(map.unstable.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("isOpenedRootMapResult", () => {
  const valid = {
    source: "current-snapshot", resourceScope: { kind: "opened-root", rootId: "root_1" }, directory: "src",
    refusal: null, files: [], directories: [{ path: "src", watermark: "sha256:a" }], skipped: [],
    watermark: "sha256:b", stable: true, unstable: [], truncated: null,
  };

  it("accepts the exact shape", () => {
    expect(isOpenedRootMapResult(valid)).toBe(true);
  });

  it("rejects unknown, inherited and mistyped fields", () => {
    expect(isOpenedRootMapResult({ ...valid, extra: 1 })).toBe(false);
    expect(isOpenedRootMapResult({ ...valid, resourceScope: { ...valid.resourceScope, extra: 1 } })).toBe(false);
    expect(isOpenedRootMapResult({ ...valid, resourceScope: { kind: "opened-root", rootId: 7 } })).toBe(false);
    expect(isOpenedRootMapResult({ ...valid, directories: [{ path: "src", watermark: 1 }] })).toBe(false);
    expect(isOpenedRootMapResult({ ...valid, directories: [{ path: "src", watermark: "w", extra: 1 }] })).toBe(false);
    expect(isOpenedRootMapResult({ ...valid, source: "history" })).toBe(false);
    expect(isOpenedRootMapResult({ ...valid, stable: "yes" })).toBe(false);
    expect(isOpenedRootMapResult({ ...valid, truncated: "bytes" })).toBe(false);
    expect(isOpenedRootMapResult(Object.assign(Object.create({ inherited: 1 }), valid))).toBe(false);
    expect(isOpenedRootMapResult(Object.create(valid))).toBe(false);
    expect(isOpenedRootMapResult(null)).toBe(false);
  });
});
