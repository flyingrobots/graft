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
    expect("content" in read && read.content).toBe(SOURCE);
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
    fs.writeFileSync(path.join(repoDir!, "small.ts"), SOURCE.replace("return 2", "return 3"));
    await workspace.fileOutline({ path: "small.ts" });

    const read = await workspace.safeRead({ path: "small.ts" });

    expect(read.projection).toBe("content");
  });

  it("delivers content, twice, when the earlier entry was only outlined and the file then changed", async () => {
    const workspace = await setup();
    await workspace.fileOutline({ path: "small.ts" });
    const edited = SOURCE.replace("b()", "c()");
    fs.writeFileSync(path.join(repoDir!, "small.ts"), edited);

    const first = await workspace.safeRead({ path: "small.ts" });
    expect(first.projection).toBe("content");
    expect("content" in first && first.content).toBe(edited);

    const second = await workspace.safeRead({ path: "small.ts" });
    expect(second.projection).toBe("cache_hit");
  });

  it("does not let changed_since consume mark an undelivered entry as delivered", async () => {
    const workspace = await setup();
    await workspace.fileOutline({ path: "small.ts" });
    const edited = SOURCE.replace("b()", "c()");
    fs.writeFileSync(path.join(repoDir!, "small.ts"), edited);
    await workspace.changedSince({ path: "small.ts", consume: true });

    const read = await workspace.safeRead({ path: "small.ts" });

    expect(read.projection).toBe("content");
    expect("content" in read && read.content).toBe(edited);
  });

  it("delivers content after consume, because a diff is not a content delivery", async () => {
    const workspace = await setup();
    await workspace.safeRead({ path: "small.ts" });
    const edited = SOURCE.replace("b()", "c()");
    fs.writeFileSync(path.join(repoDir!, "small.ts"), edited);
    await workspace.changedSince({ path: "small.ts", consume: true });

    const read = await workspace.safeRead({ path: "small.ts" });

    expect(read.projection).toBe("content");
    expect("content" in read && read.content).toBe(edited);
  });

  it("sends the new bytes after a body-only edit whose outline diff is empty", async () => {
    const workspace = await setup();
    await workspace.safeRead({ path: "small.ts" });
    const edited = SOURCE.replace("return 2", "return 3");
    fs.writeFileSync(path.join(repoDir!, "small.ts"), edited);

    const first = await workspace.safeRead({ path: "small.ts" });
    expect(first.projection).toBe("diff");

    const second = await workspace.safeRead({ path: "small.ts" });
    expect(second.projection).toBe("content");
    expect("content" in second && second.content).toBe(edited);

    const third = await workspace.safeRead({ path: "small.ts" });
    expect(third.projection).toBe("cache_hit");
  });

  it("sends the new bytes after a body-only edit consumed through changed_since", async () => {
    const workspace = await setup();
    await workspace.safeRead({ path: "small.ts" });
    const edited = SOURCE.replace("return 2", "return 3");
    fs.writeFileSync(path.join(repoDir!, "small.ts"), edited);
    await workspace.changedSince({ path: "small.ts", consume: true });

    const read = await workspace.safeRead({ path: "small.ts" });

    expect(read.projection).toBe("content");
    expect("content" in read && read.content).toBe(edited);
  });
});
