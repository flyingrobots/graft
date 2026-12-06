import { beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ESLint } from "eslint";
import { assertNeutralRepoLocalStore, classifyExit, RepoLocalStoreRefusedError } from "../../../src/git/hardened-git.js";

const REPO = path.resolve(import.meta.dirname, "../../..");

// One ESLint instance for every fixture: loading the config and its type-aware
// parser costs about 0.9 s on an idle machine (measured 2026-12-06) and well
// over 5 s under full-suite CI load, so it is paid once in a hook with its own
// bounded timeout instead of inside the first test (flyingrobots/graft#394).
let eslint: ESLint;
const ESLINT_WARMUP_TIMEOUT_MS = 60_000;

/** Messages ESLint reports for `code` linted as if it lived at `relative`. */
async function lintMessages(relative: string, code: string): Promise<readonly string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(REPO, relative) });
  return (result?.messages ?? []).filter((m) => m.severity === 2).map((m) => m.message);
}

const BYPASS = "Run Git against a repo-local store through runInRepoLocalStore";

describe("hardened Git builder guard rails", () => {
  beforeAll(async () => {
    eslint = new ESLint({ cwd: REPO });
    await eslint.lintText("export {};\n", { filePath: path.join(REPO, "src/git/repo-local-reader.ts") });
  }, ESLINT_WARMUP_TIMEOUT_MS);

  const forms: Record<string, string> = {
    "a named import": `import { hardenedGitInvocation } from "../git/hardened-git-invocation.js";\nexport const x = hardenedGitInvocation;\n`,
    "a namespace import": `import * as builder from "../git/hardened-git-invocation.js";\nexport const x = builder;\n`,
    "a dynamic import": `export const x = import("../git/hardened-git-invocation.js");\n`,
    "a re-export": `export * from "../git/hardened-git-invocation.js";\n`,
    "a named re-export": `export { hardenedGitInvocation } from "../git/hardened-git-invocation.js";\n`,
    "a renamed module path": `import { hardenedGitInvocation } from "../git/renamed-builder.js";\nexport const x = hardenedGitInvocation;\n`,
    "a name reached through a namespace": `import * as builder from "../git/renamed-builder.js";\nexport const x = builder.hardenedGitInvocation;\n`,
    "a re-export of the name": `export { hardenedGitInvocation } from "../git/renamed-builder.js";\n`,
  };
  for (const [form, code] of Object.entries(forms)) {
    it(`refuses ${form} in src`, async () => {
      const messages = await lintMessages("src/git/repo-local-reader.ts", code);
      expect(messages.some((m) => m.startsWith(BYPASS))).toBe(true);
    });
  }

  it("lets the hardened module itself load the builder", async () => {
    const messages = await lintMessages(
      "src/git/hardened-git.ts",
      `import { hardenedGitInvocation } from "./hardened-git-invocation.js";\nexport const x = hardenedGitInvocation;\n`,
    );
    expect(messages.filter((m) => m.startsWith(BYPASS))).toEqual([]);
  });
});

describe("preflight timeout", () => {
  it("refuses a FIFO config within the caller's timeout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-fifo-"));
    try {
      const store = path.join(dir, "store.git");
      const init = spawnSync("git", ["init", "--bare", "-q", store]);
      expect(init.status).toBe(0);
      fs.rmSync(path.join(store, "config"));
      expect(spawnSync("mkfifo", [path.join(store, "config")]).status).toBe(0);
      const started = Date.now();
      const refusal = await assertNeutralRepoLocalStore(store, process.env, {}, 500)
        .then(() => null, (error: unknown) => error);
      expect(refusal).toBeInstanceOf(RepoLocalStoreRefusedError);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("exit classification", () => {
  it("counts an overflow as an overflow even when Node also marks the run killed", () => {
    expect(classifyExit({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }))
      .toMatchObject({ outputExceeded: true, timedOut: false });
  });

  it("counts a kill without an overflow as a timeout", () => {
    expect(classifyExit({ killed: true })).toMatchObject({ outputExceeded: false, timedOut: true });
  });
});
