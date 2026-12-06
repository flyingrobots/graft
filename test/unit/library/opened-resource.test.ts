// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { describe, expect, it } from "vitest";
import {
  FileObjectHandle,
  OpenedResourceRefusal,
  OpenedResourceTable,
  OpenedRoot,
  objectOnlyReceiptFields,
  refusingBeneathRootOpener,
  type BeneathRootOpener,
  type OpenedResourceIdPort,
} from "../../../src/operations/opened-resource.js";
import { observeFile } from "../../../src/operations/workspace-read-view.js";

const HOST_ROOT = "/host/secret-parent/repo/docs";
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** An opener standing in for G2.6 traversal: records what it was asked to open. */
function recordingOpener(files: Record<string, string>): BeneathRootOpener & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    openBeneath(relativePath: string): Promise<Uint8Array> {
      calls.push(relativePath);
      const text = files[relativePath];
      if (text === undefined) return Promise.reject(new Error(`missing ${relativePath}`));
      return Promise.resolve(encode(text));
    },
  };
}

function sequentialIds(): OpenedResourceIdPort {
  let n = 0;
  return { next: (kind) => `${kind === "opened-root" ? "root" : "object"}_${String(++n)}` };
}

describe("opened root", () => {
  it("reads a relative path through its opener without a workspace", async () => {
    const opener = recordingOpener({ "guide/intro.md": "# Intro\n" });
    const root = new OpenedRoot("root_1", opener);

    const observed = await observeFile(root, "guide/intro.md");

    expect(observed.utf8).toBe("# Intro\n");
    expect(opener.calls).toEqual(["guide/intro.md"]);
    expect(root.resourceScope()).toEqual({ kind: "opened-root", rootId: "root_1" });
  });

  it.each([
    ["absolute", "/etc/passwd"],
    ["parent escape", "../repo/src/secret.ts"],
    ["inner parent escape", "guide/../../secret.ts"],
    ["dot segment", "./guide/intro.md"],
    ["empty", ""],
    ["backslash", "guide\\intro.md"],
    ["nul byte", "guide/intro.md\0"],
    ["empty segment", "guide//intro.md"],
    ["drive-qualified", "C:secret"],
    ["control character", "guide/in\u0007tro.md"],
    ["C1 control character", "guide/in\u0085tro.md"],
    ["non-NFC text", "guide/cafe\u0301.md"],
    ["lone surrogate", "guide/\uD800.md"],
    ["over-long (4097 bytes)", "a".repeat(4097)],
  ])("refuses a %s path before opening anything", async (_label, path) => {
    const opener = recordingOpener({ "guide/intro.md": "# Intro\n" });
    const root = new OpenedRoot("root_1", opener);

    await expect(root.readBytes(path)).rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
    expect(opener.calls).toEqual([]);
  });

  it("accepts a path of exactly 4096 bytes and a name with glob characters", async () => {
    const long = "a".repeat(4096);
    const opener = recordingOpener({ [long]: "x", "notes/[draft]*.md": "y" });
    const root = new OpenedRoot("root_1", opener);

    await root.readBytes(long);
    await root.readBytes("notes/[draft]*.md");

    expect(opener.calls).toEqual([long, "notes/[draft]*.md"]);
  });

  it("fails closed when no race-safe traversal exists for the platform", async () => {
    const root = new OpenedRoot("root_1", refusingBeneathRootOpener());

    await expect(root.readBytes("guide/intro.md")).rejects.toMatchObject({
      code: "TRAVERSAL_UNSUPPORTED",
    });
  });

  it("does not disclose the host path of the root or its parent", async () => {
    const root = new OpenedRoot("root_1", recordingOpener({}));
    const disclosed = JSON.stringify(root.resourceScope());

    expect(disclosed).not.toContain("secret-parent");
    expect(disclosed).not.toContain(HOST_ROOT);
    await expect(root.readBytes("../x")).rejects.toSatisfy(
      (error: unknown) => error instanceof OpenedResourceRefusal && !error.message.includes("secret-parent"),
    );
  });
});

describe("file object", () => {
  it("reads its already-opened object and reports an object-only scope", async () => {
    const handle = new FileObjectHandle("object_1", { readBytes: () => Promise.resolve(encode("hi")) });

    expect(new TextDecoder().decode(await handle.readBytes())).toBe("hi");
    expect(handle.resourceScope()).toEqual({ kind: "file-object", objectId: "object_1" });
  });

  it("produces an object-only receipt without a fake workspace", () => {
    const handle = new FileObjectHandle("object_1", { readBytes: () => Promise.resolve(encode("")) });

    expect(objectOnlyReceiptFields(handle)).toEqual({
      resourceScope: { kind: "file-object", objectId: "object_1" },
      workspace: null,
      workspaceView: null,
      incarnation: null,
      storage: { registry: "none", cache: "memory" },
    });
  });
});

describe("opened resource table", () => {
  it("resolves a handle only for the holder that opened it", () => {
    const table = new OpenedResourceTable(sequentialIds());
    const root = table.openRoot("session-a", recordingOpener({}));
    const object = table.openObject("session-a", { readBytes: () => Promise.resolve(encode("")) });

    expect(table.resolve("session-a", root.rootId)).toBe(root);
    expect(table.resolve("session-a", object.objectId)).toBe(object);
    expect(table.resolve("session-b", root.rootId)).toBeNull();
    expect(table.resolve("session-b", object.objectId)).toBeNull();
    expect(table.resolve("session-a", "root_999")).toBeNull();
  });

  it("issues opaque ids from the injected port and forgets released handles", () => {
    const table = new OpenedResourceTable(sequentialIds());
    const root = table.openRoot("session-a", recordingOpener({}));

    expect(root.rootId).toBe("root_1");
    expect(table.release("session-b", root.rootId)).toBe(false);
    expect(table.resolve("session-a", root.rootId)).toBe(root);
    expect(table.release("session-a", root.rootId)).toBe(true);
    expect(table.resolve("session-a", root.rootId)).toBeNull();
  });

  it("refuses an id port that reissues a live id", () => {
    const table = new OpenedResourceTable({ next: () => "root_same" });
    table.openRoot("session-a", recordingOpener({}));

    expect(() => table.openRoot("session-b", recordingOpener({}))).toThrow(OpenedResourceRefusal);
    expect(table.resolve("session-b", "root_same")).toBeNull();
  });
});
