// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import {
  OpenedResourceRefusal,
  type OpenedResourceRefusalCode,
} from "../../../src/operations/opened-resource.js";

const supported = process.platform === "linux" || process.platform === "darwin";
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

async function refusalOf(promise: Promise<unknown>): Promise<OpenedResourceRefusalCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OpenedResourceRefusal) return error.code;
    throw error;
  }
  throw new Error("expected a refusal, but the read succeeded");
}

let scratch: string;
let root: string;
let outside: string;
const held: HeldDirectory[] = [];

async function openRoot(options?: Parameters<typeof openRootDirectory>[1]): Promise<HeldDirectory> {
  const dir = await openRootDirectory(root, options);
  held.push(dir);
  return dir;
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g26-")));
  root = join(scratch, "root");
  outside = join(scratch, "outside");
  mkdirSync(join(root, "sub", "deep"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "a.txt"), "inside-a");
  writeFileSync(join(root, "empty.txt"), "");
  writeFileSync(join(root, "sub", "deep", "b.txt"), "inside-b");
  writeFileSync(join(outside, "secret.txt"), "SECRET");
});

afterEach(async () => {
  for (const dir of held.splice(0)) await dir.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe("unsupported platform", () => {
  it("refuses every read instead of falling back to a path read", async () => {
    const dir = await openRoot({ platform: "win32" });
    expect(await refusalOf(dir.opener.openBeneath("a.txt"))).toBe("TRAVERSAL_UNSUPPORTED");
  });
});

describe.skipIf(!supported)("beneath-root traversal", () => {
  it("reads nested files and empty files", async () => {
    const dir = await openRoot();
    expect(text(await dir.opener.openBeneath("a.txt"))).toBe("inside-a");
    expect(text(await dir.opener.openBeneath("sub/deep/b.txt"))).toBe("inside-b");
    expect((await dir.opener.openBeneath("empty.txt")).byteLength).toBe(0);
  });

  it("refuses a missing file", async () => {
    const dir = await openRoot();
    expect(await refusalOf(dir.opener.openBeneath("nope.txt"))).toBe("NOT_FOUND");
    expect(await refusalOf(dir.opener.openBeneath("a.txt/child"))).toBe("NOT_FOUND");
  });

  it("refuses a symlink final component, outside or inside the root", async () => {
    symlinkSync(join(outside, "secret.txt"), join(root, "out.txt"));
    symlinkSync(join(root, "a.txt"), join(root, "in.txt"));
    const dir = await openRoot();
    expect(await refusalOf(dir.opener.openBeneath("out.txt"))).toBe("SYMLINK_REFUSED");
    expect(await refusalOf(dir.opener.openBeneath("in.txt"))).toBe("SYMLINK_REFUSED");
  });

  it("refuses a symlink in an intermediate directory", async () => {
    symlinkSync(outside, join(root, "linkdir"));
    symlinkSync(join(root, "sub"), join(root, "innerlink"));
    const dir = await openRoot();
    expect(await refusalOf(dir.opener.openBeneath("linkdir/secret.txt"))).toBe("SYMLINK_REFUSED");
    expect(await refusalOf(dir.opener.openBeneath("innerlink/deep/b.txt"))).toBe("SYMLINK_REFUSED");
  });

  it("refuses a directory target", async () => {
    const dir = await openRoot();
    expect(await refusalOf(dir.opener.openBeneath("sub"))).toBe("SPECIAL_FILE");
  });

  it("refuses a FIFO without blocking", async () => {
    execFileSync("mkfifo", [join(root, "pipe")]);
    const dir = await openRoot();
    expect(await refusalOf(dir.opener.openBeneath("pipe"))).toBe("SPECIAL_FILE");
  });

  it("refuses an oversize file before reading it", async () => {
    writeFileSync(join(root, "big.bin"), Buffer.alloc(2048, 1));
    const dir = await openRoot({ policy: { maxBytes: 1024 } });
    expect(await refusalOf(dir.opener.openBeneath("big.bin"))).toBe("TOO_LARGE");
    expect((await dir.opener.openBeneath("a.txt")).byteLength).toBe(8);
  });

  it("does not follow the root path after it was replaced by a symlink", async () => {
    const dir = await openRoot();
    renameSync(root, join(scratch, "root-moved"));
    symlinkSync(outside, root);
    const outcome = await dir.opener.openBeneath("secret.txt").then(
      (bytes) => text(bytes),
      (error: unknown) => (error instanceof OpenedResourceRefusal ? error.code : "other-error"),
    );
    expect(outcome).not.toBe("SECRET");
  });

  it("never reads a directory that replaced the root after it was opened", async () => {
    const dir = await openRoot();
    renameSync(root, join(scratch, "root-moved"));
    mkdirSync(root);
    writeFileSync(join(root, "a.txt"), "REPLACED");
    const outcome = await dir.opener.openBeneath("a.txt").then(
      (bytes) => text(bytes),
      (error: unknown) => (error instanceof OpenedResourceRefusal ? error.code : "other-error"),
    );
    expect(outcome).not.toBe("REPLACED");
  });

  it("never returns outside bytes while a component is swapped for a symlink", async () => {
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "f"), "inside-f");
    writeFileSync(join(outside, "f"), "SECRET");
    writeFileSync(join(root, "swap-file"), "inside-file");
    writeFileSync(join(outside, "swap-file"), "SECRET");
    const swapper = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const [root, outside] = process.argv.slice(1);
      const d = root + "/d", real = root + "/d-real", f = root + "/swap-file", fr = root + "/swap-file-real";
      for (;;) {
        try {
          fs.renameSync(d, real); fs.symlinkSync(outside, d); fs.unlinkSync(d); fs.renameSync(real, d);
          fs.renameSync(f, fr); fs.symlinkSync(outside + "/swap-file", f); fs.unlinkSync(f); fs.renameSync(fr, f);
        } catch {}
      }
    `, root, outside], { stdio: "ignore" });
    try {
      const dir = await openRoot();
      const outcomes: string[] = [];
      for (let i = 0; i < 1500; i += 1) {
        for (const path of ["d/f", "swap-file"]) {
          outcomes.push(await dir.opener.openBeneath(path).then(
            (bytes) => text(bytes),
            (error: unknown) => {
              if (error instanceof OpenedResourceRefusal) return error.code;
              throw error;
            },
          ));
        }
      }
      expect(outcomes).not.toContain("SECRET");
    } finally {
      swapper.kill("SIGKILL");
    }
  }, 60_000);

  it("never returns outside bytes while the root itself is renamed away and back", async () => {
    const swapper = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const [root, outside, scratch] = process.argv.slice(1);
      const away = scratch + "/root-away", tmp = scratch + "/outside-away";
      for (;;) {
        try {
          fs.renameSync(root, away); fs.renameSync(outside, root);
          fs.renameSync(root, tmp); fs.renameSync(away, root); fs.renameSync(tmp, outside);
        } catch {}
      }
    `, root, outside, scratch], { stdio: "ignore" });
    try {
      const dir = await openRoot();
      const outcomes: string[] = [];
      for (let i = 0; i < 800; i += 1) {
        outcomes.push(await dir.opener.openBeneath("a.txt").then(
          (bytes) => text(bytes),
          (error: unknown) => {
            if (error instanceof OpenedResourceRefusal) return error.code;
            return "other-error";
          },
        ));
      }
      expect(outcomes).not.toContain("SECRET");
    } finally {
      swapper.kill("SIGKILL");
    }
  }, 60_000);

  it("does not report a permission error as a missing file", async () => {
    if (process.getuid?.() === 0) return;
    mkdirSync(join(root, "locked"));
    writeFileSync(join(root, "locked", "f"), "x");
    chmodSync(join(root, "locked"), 0o000);
    try {
      const dir = await openRoot();
      expect(await refusalOf(dir.opener.openBeneath("locked/f"))).toBe("OPEN_FAILED");
    } finally {
      chmodSync(join(root, "locked"), 0o755);
    }
  });

  it("lets an in-flight read finish before close releases the root", async () => {
    const dir = await openRoot();
    const reads = Array.from({ length: 40 }, () => dir.opener.openBeneath("sub/deep/b.txt"));
    const closing = dir.close();
    const results = await Promise.all(reads.map((r) => r.then((b) => text(b), (e: unknown) => e)));
    await closing;
    for (const result of results) {
      expect(result === "inside-b" || (result instanceof OpenedResourceRefusal && result.code === "ROOT_CLOSED")).toBe(true);
    }
  });

  it("serves concurrent reads and refuses a closed root after restart", async () => {
    const first = await openRoot();
    const reads = await Promise.all(Array.from({ length: 50 }, () => first.opener.openBeneath("a.txt")));
    expect(reads.every((bytes) => text(bytes) === "inside-a")).toBe(true);
    await first.close();
    expect(await refusalOf(first.opener.openBeneath("a.txt"))).toBe("ROOT_CLOSED");
    const second = await openRoot();
    expect(text(await second.opener.openBeneath("a.txt"))).toBe("inside-a");
  });
});

describe.skipIf(process.platform !== "linux")("linux mount policy", () => {
  it("refuses a path that crosses a mount point beneath the root, unless allowed", async () => {
    const mountInfo = (): string =>
      `36 35 8:1 / ${join(root, "sub")} rw - ext4 /dev/sda1 rw\n`;
    const denied = await openRoot({ mountInfo });
    expect(await refusalOf(denied.opener.openBeneath("sub/deep/b.txt"))).toBe("MOUNT_CROSSING");
    expect(text(await denied.opener.openBeneath("a.txt"))).toBe("inside-a");
    const allowed = await openRoot({ mountInfo, policy: { mountCrossing: "allow" } });
    expect(text(await allowed.opener.openBeneath("sub/deep/b.txt"))).toBe("inside-b");
  });
});

describe.skipIf(process.platform !== "darwin")("darwin root anchoring", () => {
  it("refuses a read opened through an attacker directory that stood in for the root during the open", async () => {
    writeFileSync(join(outside, "a.txt"), "SECRET");
    const away = join(scratch, "root-away");
    const dir = await openRoot({
      testHooks: {
        beforeOpen: () => {
          renameSync(root, away);
          renameSync(outside, root);
        },
        afterOpen: () => {
          renameSync(root, outside);
          renameSync(away, root);
        },
      },
    });
    const outcome = await dir.opener.openBeneath("a.txt").then(
      (bytes) => text(bytes),
      (error: unknown) => (error instanceof OpenedResourceRefusal ? error.code : "other-error"),
    );
    expect(outcome).toBe("PATH_OUTSIDE_ROOT");
  });

  it("still reads inside the root after the root is renamed and restored between reads", async () => {
    const dir = await openRoot();
    renameSync(root, join(scratch, "root-away"));
    renameSync(join(scratch, "root-away"), root);
    expect(text(await dir.opener.openBeneath("a.txt"))).toBe("inside-a");
  });
});

describe.skipIf(process.platform !== "linux")("linux leaf and close", () => {
  it("refuses a leaf that is itself a mount point", async () => {
    const mountInfo = (): string => `36 35 8:1 / ${join(root, "a.txt")} rw - ext4 /dev/sda1 rw\n`;
    const dir = await openRoot({ mountInfo });
    expect(await refusalOf(dir.opener.openBeneath("a.txt"))).toBe("MOUNT_CROSSING");
  });
});
