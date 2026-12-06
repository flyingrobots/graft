// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import {
  OpenedResourceRefusal,
  OpenedRoot,
  type BeneathRootOpener,
  type OpenedResourceRefusalCode,
} from "../../../src/operations/opened-resource.js";
import { safeReadOpenedRoot } from "../../../src/operations/opened-root-safe-read.js";

const codec = new CanonicalJsonCodec();
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function opener(files: Record<string, Uint8Array>, refuse: Record<string, OpenedResourceRefusalCode> = {}): BeneathRootOpener & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    openBeneath(path: string): Promise<Uint8Array> {
      calls.push(path);
      const code = refuse[path];
      if (code !== undefined) return Promise.reject(new OpenedResourceRefusal(code, "refused"));
      const bytes = files[path];
      return bytes === undefined
        ? Promise.reject(new OpenedResourceRefusal("NOT_FOUND", "absent"))
        : Promise.resolve(bytes);
    },
  };
}

const KEYS = ["basis", "read", "resourceScope"];

describe("safeReadOpenedRoot", () => {
  it("returns content and a basis that is the digest of the observed bytes", async () => {
    const bytes = enc("export const a = 1;\n");
    const o = opener({ "src/a.ts": bytes });
    const result = await safeReadOpenedRoot(new OpenedRoot("root_1", o), "src/a.ts", { codec });
    expect(Object.keys(result).sort()).toEqual(KEYS);
    expect(result.read.projection).toBe("content");
    expect(result.read.path).toBe("src/a.ts");
    expect(result.read.content).toBe("export const a = 1;\n");
    expect(result.basis).toEqual({ digest: sha(bytes), bytes: bytes.byteLength });
    expect(result.resourceScope).toEqual({ kind: "opened-root", rootId: "root_1" });
  });

  it("observes the file once, so policy, projection and basis describe the same bytes", async () => {
    let reads = 0;
    const versions = [enc("const v = 1;\n"), enc("const v = 2;\n")];
    const flipping: BeneathRootOpener = {
      openBeneath: () => Promise.resolve(versions[reads++ % 2]!),
    };
    const result = await safeReadOpenedRoot(new OpenedRoot("root_1", flipping), "a.ts", { codec });
    expect(reads).toBe(1);
    expect(result.read.content).toBe("const v = 1;\n");
    expect(result.basis?.digest).toBe(sha(versions[0]!));
  });

  it("applies read policy to the observed bytes and withholds their basis", async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const result = await safeReadOpenedRoot(new OpenedRoot("r", opener({ "logo.png": bytes })), "logo.png", { codec });
    expect(result.read.projection).toBe("refused");
    expect(result.basis).toBeNull();
    expect(JSON.stringify(result)).not.toContain(sha(bytes));
  });

  it("withholds the basis of a graftignored file", async () => {
    const bytes = enc("TOKEN=hunter2\n");
    const result = await safeReadOpenedRoot(new OpenedRoot("r", opener({ "secret.ts": bytes })), "secret.ts", {
      codec,
      graftignorePatterns: ["secret.ts"],
    });
    expect(result.read.projection).toBe("refused");
    expect(result.basis).toBeNull();
  });

  it("withholds the basis of a banned lockfile", async () => {
    const bytes = enc("{}\n");
    const result = await safeReadOpenedRoot(new OpenedRoot("r", opener({ "package-lock.json": bytes })), "package-lock.json", { codec });
    expect(result.read.projection).toBe("refused");
    expect(result.basis).toBeNull();
  });

  it("keeps the basis when the projection is an outline", async () => {
    const bytes = enc(Array.from({ length: 700 }, (_, i) => `export const v${String(i)} = ${String(i)};`).join("\n") + "\n");
    const result = await safeReadOpenedRoot(new OpenedRoot("r", opener({ "big.ts": bytes })), "big.ts", { codec });
    expect(result.read.projection).toBe("outline");
    expect(result.basis).toEqual({ digest: sha(bytes), bytes: bytes.byteLength });
  });

  it("refuses invalid UTF-8 content without substituting characters", async () => {
    const bytes = new Uint8Array([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0xff, 0x0a]);
    const result = await safeReadOpenedRoot(new OpenedRoot("r", opener({ "a.ts": bytes })), "a.ts", { codec });
    expect(result.read.projection).toBe("refused");
    expect(result.read.reason).toBe("INVALID_UTF8");
    expect(result.read.content).toBeUndefined();
    expect(result.basis).toBeNull();
  });

  it.each(["SYMLINK_REFUSED", "SPECIAL_FILE", "TOO_LARGE", "MOUNT_CROSSING", "TRAVERSAL_UNSUPPORTED", "ROOT_CHANGED", "PATH_OUTSIDE_ROOT"] as const)(
    "turns opener refusal %s into a refused result with no basis",
    async (code) => {
      const result = await safeReadOpenedRoot(new OpenedRoot("r", opener({}, { "x.ts": code })), "x.ts", { codec });
      expect(result.read.projection).toBe("refused");
      expect(result.read.reason).toBe(code);
      expect(result.read.content).toBeUndefined();
      expect(result.basis).toBeNull();
    },
  );

  it("reports a missing file as an error with no basis", async () => {
    const result = await safeReadOpenedRoot(new OpenedRoot("r", opener({})), "gone.ts", { codec });
    expect(result.read.projection).toBe("error");
    expect(result.read.reason).toBe("NOT_FOUND");
    expect(result.basis).toBeNull();
  });

  it("refuses a lexically invalid path before the opener is called", async () => {
    const o = opener({ "a.ts": enc("x") });
    for (const bad of ["../a.ts", "/etc/passwd", "a//b", ""]) {
      const result = await safeReadOpenedRoot(new OpenedRoot("r", o), bad, { codec });
      expect(result.read.projection).toBe("refused");
      expect(result.read.reason).toBe("PATH_OUTSIDE_ROOT");
    }
    expect(o.calls).toEqual([]);
  });

  it("does not mask an unexpected opener failure as a refusal", async () => {
    const broken: BeneathRootOpener = { openBeneath: () => Promise.reject(new TypeError("bug")) };
    await expect(safeReadOpenedRoot(new OpenedRoot("r", broken), "a.ts", { codec })).rejects.toThrow("bug");
  });

  it("never puts a host path in a refusal result", async () => {
    const hostile: BeneathRootOpener = {
      openBeneath: () => Promise.reject(new OpenedResourceRefusal("OPEN_FAILED", "/Users/secret/host/path")),
    };
    const result = await safeReadOpenedRoot(new OpenedRoot("r", hostile), "a.ts", { codec });
    expect(JSON.stringify(result)).not.toContain("/Users/secret");
  });
});
