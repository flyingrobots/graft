import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { nodeGit } from "../../../src/adapters/node-git.js";
import { nodePathOps } from "../../../src/adapters/node-paths.js";
import { cleanupTestRepo, createTestRepo, git } from "../../helpers/git.js";
import { openWarp } from "../../../src/warp/open.js";
import { indexHead } from "../../../src/warp/index-head.js";
import { createGitWarpStructuralReadingPort } from "../../../src/warp/structural-reading-adapter.js";
import type { WarpContext } from "../../../src/warp/context.js";

// Independent fixture oracle for structural readings (ADR 0001 decision D8,
// flyingrobots/graft#310).
//
// Oracle: every expected answer below was written by hand from the fixture
// source and the reading's documented contract, before any substrate was run:
// - reference count: the distinct other files that reference the symbol
//   (src/ports/structural-reading.ts, SymbolReferenceReadingPayload; ROADMAP A4b);
// - dead symbols: symbols present at an indexed boundary and absent at a later
//   one, never re-added, identified by file and name (src/warp/dead-symbols.ts).
// Expected answers are never computed from git-warp or Echo output. Where the
// current git-warp path disagrees, the disagreement is recorded in
// KNOWN_MISMATCHES with its diagnosis, so it stays visible and pinned.

type Files = Readonly<Record<string, string | null>>;

interface Step {
  /** File writes for this commit; null deletes the file. */
  readonly files: Files;
  /** Whether the index is updated at this commit. */
  readonly index: boolean;
  /** Optional branch operation before the files are written. */
  readonly branch?: { readonly checkout: string; readonly create?: boolean } | undefined;
  /** Merge this branch into the current one instead of writing files. */
  readonly merge?: string | undefined;
}

interface DeadExpectation {
  readonly name: string;
  readonly filePath: string;
  /** Step index (0-based) of the last indexed boundary where it was present. */
  readonly lastPresentStep: number;
  /** Step index of the first indexed boundary where it was absent. */
  readonly firstAbsentStep: number;
}

interface DeadCase {
  readonly id: string;
  readonly promise: string;
  readonly steps: readonly Step[];
  readonly expected: readonly DeadExpectation[];
}

interface RefCase {
  readonly id: string;
  readonly promise: string;
  readonly files: Files;
  readonly symbol: { readonly name: string; readonly filePath: string };
  readonly expectedFiles: readonly string[];
  /**
   * Expected `referenceConfidence`. Written by hand: an import that resolves
   * to no file is not evidence about the library, so it leaves the count
   * complete; nothing here is ambiguous enough to make it partial.
   */
  readonly expectedConfidence: "complete" | "partial";
  /** Calibration status of the case (Testing Standards rule 4). */
  readonly guard?: string | undefined;
}

const fn = (name: string): string => `export function ${name}(): number { return 1; }\n`;

const DEAD_CASES: readonly DeadCase[] = [
  {
    id: "dead-removal",
    promise: "a symbol removed between two indexed boundaries is dead, bounded by those boundaries",
    steps: [
      { files: { "src/a.ts": fn("alpha") + fn("beta") }, index: true },
      { files: { "src/a.ts": fn("alpha") }, index: true },
    ],
    expected: [{ name: "beta", filePath: "src/a.ts", lastPresentStep: 0, firstAbsentStep: 1 }],
  },
  {
    id: "dead-readded",
    promise: "a symbol removed and later re-added is not dead",
    steps: [
      { files: { "src/a.ts": fn("alpha") + fn("beta") }, index: true },
      { files: { "src/a.ts": fn("alpha") }, index: true },
      { files: { "src/a.ts": fn("alpha") + fn("beta") }, index: true },
    ],
    expected: [],
  },
  {
    id: "dead-rename",
    promise: "a rename is a removal of the old name; the new name is not dead",
    steps: [
      { files: { "src/a.ts": fn("alpha") }, index: true },
      { files: { "src/a.ts": fn("gamma") }, index: true },
    ],
    expected: [{ name: "alpha", filePath: "src/a.ts", lastPresentStep: 0, firstAbsentStep: 1 }],
  },
  {
    id: "dead-move",
    promise: "moving a symbol to another file makes the old file's symbol dead",
    steps: [
      { files: { "src/a.ts": fn("alpha"), "src/b.ts": fn("other") }, index: true },
      { files: { "src/a.ts": fn("keep"), "src/b.ts": fn("other") + fn("alpha") }, index: true },
    ],
    expected: [{ name: "alpha", filePath: "src/a.ts", lastPresentStep: 0, firstAbsentStep: 1 }],
  },
  {
    id: "dead-duplicate-content",
    promise: "identical symbols in two files are distinct; removing one leaves the other alive",
    steps: [
      { files: { "src/a.ts": fn("same"), "src/b.ts": fn("same") + fn("other") }, index: true },
      { files: { "src/b.ts": fn("other") }, index: true },
    ],
    expected: [{ name: "same", filePath: "src/b.ts", lastPresentStep: 0, firstAbsentStep: 1 }],
  },
  {
    id: "dead-unindexed-boundary",
    promise: "a removal at an unindexed commit is bounded by the indexed boundaries around it",
    steps: [
      { files: { "src/a.ts": fn("alpha") + fn("beta") }, index: true },
      { files: { "src/a.ts": fn("alpha") }, index: false },
      { files: { "src/a.ts": fn("alpha") + fn("delta") }, index: true },
    ],
    expected: [{ name: "beta", filePath: "src/a.ts", lastPresentStep: 0, firstAbsentStep: 2 }],
  },
  {
    id: "dead-branch-merge",
    promise: "a removal made on a branch and merged is dead at the merge boundary",
    steps: [
      { files: { "src/a.ts": fn("alpha") + fn("beta") }, index: true },
      { branch: { checkout: "feature", create: true }, files: { "src/a.ts": fn("alpha") }, index: false },
      { branch: { checkout: "main" }, files: { "src/c.ts": fn("gamma") }, index: false },
      { merge: "feature", files: {}, index: true },
    ],
    expected: [{ name: "beta", filePath: "src/a.ts", lastPresentStep: 0, firstAbsentStep: 3 }],
  },
];

const REF_CASES: readonly RefCase[] = [
  {
    id: "ref-two-files",
    promise: "two importing files count as two references",
    files: {
      "src/lib.ts": fn("alpha"),
      "src/b.ts": "import { alpha } from './lib';\nalpha();\n",
      "src/c.ts": "import { alpha } from './lib';\nalpha();\n",
    },
    symbol: { name: "alpha", filePath: "src/lib.ts" },
    expectedFiles: ["src/b.ts", "src/c.ts"],
    expectedConfidence: "complete",
  },
  {
    id: "ref-repeated-use",
    promise: "repeated use and repeated imports within one file count that file once",
    files: {
      "src/lib.ts": fn("alpha"),
      "src/b.ts": "import { alpha } from './lib';\nimport { alpha as again } from './lib';\nalpha();\nalpha();\nagain();\n",
    },
    symbol: { name: "alpha", filePath: "src/lib.ts" },
    expectedFiles: ["src/b.ts"],
    expectedConfidence: "complete",
  },
  {
    id: "ref-same-file-only",
    promise: "use inside the defining file is not a reference from another file",
    guard:
      "not calibrated on the git-warp path: its reference reading scans imports, and a file never imports itself, so no fault there can make same-file use count; kept as a guard for substrates that see same-file use",
    files: {
      "src/lib.ts": fn("alpha") + "export function user(): number { return alpha(); }\n",
    },
    symbol: { name: "alpha", filePath: "src/lib.ts" },
    expectedFiles: [],
    expectedConfidence: "complete",
  },
  {
    id: "ref-alias",
    promise: "an aliased import references the original symbol",
    files: {
      "src/lib.ts": fn("alpha"),
      "src/b.ts": "import { alpha as renamed } from './lib';\nrenamed();\n",
    },
    symbol: { name: "alpha", filePath: "src/lib.ts" },
    expectedFiles: ["src/b.ts"],
    expectedConfidence: "complete",
  },
  {
    id: "ref-namespace",
    promise: "a namespace import followed by member access references the symbol",
    files: {
      "src/lib.ts": fn("alpha"),
      "src/b.ts": "import * as lib from './lib';\nlib.alpha();\n",
    },
    symbol: { name: "alpha", filePath: "src/lib.ts" },
    expectedFiles: ["src/b.ts"],
    expectedConfidence: "complete",
  },
  {
    id: "ref-unresolved",
    promise: "an import of a missing module references nothing in the library",
    files: {
      "src/lib.ts": fn("alpha"),
      "src/b.ts": "import { alpha } from './missing';\nalpha();\n",
    },
    symbol: { name: "alpha", filePath: "src/lib.ts" },
    expectedFiles: [],
    expectedConfidence: "complete",
  },
];

/**
 * Disagreements between the hand-written oracle and the current git-warp path,
 * each with its diagnosis. Each entry pins the exact observed value, so a
 * change in either direction fails and is reviewed (Testing Standards rule 17).
 */
const KNOWN_MISMATCHES: Readonly<Record<string, { readonly observed: unknown; readonly diagnosis: string }>> = {};

describe("structural fixture oracle: git-warp path", { timeout: 60000 }, () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = createTestRepo("graft-fixture-oracle-");
  });

  afterEach(async () => {
    await cleanupTestRepo(repoDir);
  });

  function apply(files: Files): void {
    for (const [filePath, content] of Object.entries(files)) {
      const full = path.join(repoDir, filePath);
      if (content === null) {
        fs.rmSync(full, { force: true });
      } else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
    }
  }

  function commit(message: string): string {
    git(repoDir, "add -A");
    git(repoDir, `commit --allow-empty -m '${message}'`);
    return git(repoDir, "rev-parse HEAD").trim();
  }

  async function openCtx(): Promise<WarpContext> {
    return { app: await openWarp({ cwd: repoDir }), strandId: null };
  }

  function trackedTs(): string[] {
    return git(repoDir, "ls-files")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.endsWith(".ts"));
  }

  async function index(ctx: WarpContext): Promise<void> {
    await indexHead({ cwd: repoDir, git: nodeGit, pathOps: nodePathOps, ctx, paths: trackedTs() });
  }

  function port(ctx: WarpContext) {
    return createGitWarpStructuralReadingPort({
      projectRoot: repoDir,
      git: nodeGit,
      pathOps: nodePathOps,
      getWarp: () => Promise.resolve(ctx),
    });
  }

  function check(id: string, observed: unknown, expected: unknown): void {
    const known = KNOWN_MISMATCHES[id];
    if (known === undefined) {
      expect(observed, id).toEqual(expected);
    } else {
      expect(observed, `${id} (known mismatch: ${known.diagnosis})`).toEqual(known.observed);
      expect(known.observed, `${id} must still disagree with the oracle`).not.toEqual(expected);
    }
  }

  for (const c of DEAD_CASES) {
    it(`${c.id}: ${c.promise}`, async () => {
      const ctx = await openCtx();
      const shas: string[] = [];
      for (const [i, step] of c.steps.entries()) {
        if (step.branch !== undefined) {
          git(repoDir, `checkout ${step.branch.create === true ? "-b " : ""}${step.branch.checkout}`);
        }
        if (step.merge !== undefined) {
          git(repoDir, `merge --no-ff -m 'merge ${step.merge}' ${step.merge}`);
          shas.push(git(repoDir, "rev-parse HEAD").trim());
        } else {
          apply(step.files);
          shas.push(commit(`step ${String(i)}`));
        }
        if (step.index) await index(ctx);
      }

      const reading = await port(ctx).findDeadSymbols();
      const observed = reading.payload.symbols
        .map((s) => ({
          name: s.name,
          filePath: s.filePath,
          lastPresent: s.lastObservedPresentAt,
          firstAbsent: s.firstObservedAbsentAt,
        }))
        .sort((a, b) => `${a.filePath}:${a.name}`.localeCompare(`${b.filePath}:${b.name}`));
      const expected = c.expected
        .map((e) => ({
          name: e.name,
          filePath: e.filePath,
          lastPresent: shas[e.lastPresentStep],
          firstAbsent: shas[e.firstAbsentStep],
        }))
        .sort((a, b) => `${a.filePath}:${a.name}`.localeCompare(`${b.filePath}:${b.name}`));
      check(c.id, observed, expected);
    });
  }

  for (const c of REF_CASES) {
    it(`${c.id}: ${c.promise}`, async () => {
      apply(c.files);
      commit("fixture");
      const ctx = await openCtx();
      await index(ctx);

      const reading = await port(ctx).countSymbolReferences({
        symbolName: c.symbol.name,
        filePath: c.symbol.filePath,
      });
      const observed = {
        referenceCount: reading.payload.referenceCount,
        referencingFiles: [...reading.payload.referencingFiles].sort(),
        referenceConfidence: reading.payload.referenceConfidence,
        referenceWarnings: reading.payload.referenceWarnings ?? [],
      };
      const expected = {
        referenceCount: c.expectedFiles.length,
        referencingFiles: [...c.expectedFiles].sort(),
        referenceConfidence: c.expectedConfidence,
        referenceWarnings: [],
      };
      check(c.id, observed, expected);
    });
  }
});
