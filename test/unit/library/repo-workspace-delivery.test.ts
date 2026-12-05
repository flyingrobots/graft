import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRepoWorkspace } from "../../../src/index.js";
import { cleanupTestRepo, createCommittedTestRepo } from "../../helpers/git.js";

const SOURCE = "export function a(): number {\n  return 1;\n}\nexport function b(): number {\n  return 2;\n}\n";

describe("safe_read reread suppression tracks delivery, not parsing (#274)", () => {
  let repoDir: string | null = null;

  afterEach(async () => {
    if (repoDir !== null) {
      await cleanupTestRepo(repoDir);
      repoDir = null;
    }
  });

  async function setup() {
    repoDir = createCommittedTestRepo("graft-delivery-", { "small.ts": SOURCE });
    return createRepoWorkspace({ cwd: repoDir });
  }

  it("delivers content on safe_read after only file_outline saw the bytes", async () => {
    const workspace = await setup();
    await workspace.fileOutline({ path: "small.ts" });

    const read = await workspace.safeRead({ path: "small.ts" });

    expect(read.projection).toBe("content");
    expect(read.content).toBe(SOURCE);
  });

  it("delivers content on safe_read after only a changedSince observation consumed the bytes", async () => {
    const workspace = await setup();
    await workspace.safeRead({ path: "small.ts" });
    fs.writeFileSync(path.join(repoDir as string, "small.ts"), SOURCE.replace("return 2", "return 3"));
    await workspace.changedSince({ path: "small.ts", consume: true });

    const read = await workspace.safeRead({ path: "small.ts" });

    expect(read.projection).toBe("content");
    expect(read.content).toContain("return 3");
  });

  it("still suppresses a repeat safe_read once content was delivered", async () => {
    const workspace = await setup();
    await workspace.safeRead({ path: "small.ts" });

    const again = await workspace.safeRead({ path: "small.ts" });

    expect(again.projection).toBe("cache_hit");
  });

  it("keeps suppressing after a later file_outline of the same delivered bytes", async () => {
    const workspace = await setup();
    await workspace.safeRead({ path: "small.ts" });
    await workspace.fileOutline({ path: "small.ts" });

    const again = await workspace.safeRead({ path: "small.ts" });

    expect(again.projection).toBe("cache_hit");
  });

  it("does not carry delivery over to changed bytes seen only by file_outline", async () => {
    const workspace = await setup();
    await workspace.safeRead({ path: "small.ts" });
    fs.writeFileSync(path.join(repoDir as string, "small.ts"), SOURCE.replace("return 2", "return 3"));
    await workspace.fileOutline({ path: "small.ts" });

    const read = await workspace.safeRead({ path: "small.ts" });

    expect(read.projection).toBe("content");
  });
});
