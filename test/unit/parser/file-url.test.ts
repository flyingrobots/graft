import { describe, expect, it } from "vitest";
import { fileUrlToPath } from "../../../src/parser/file-url.js";

describe("fileUrlToPath", () => {
  it.each([
    ["file:///usr/lib/a.wasm", "/usr/lib/a.wasm"],
    ["file:///C:/app/a.wasm", "C:/app/a.wasm"],
    ["file:///tmp/with%20space/a.wasm", "/tmp/with space/a.wasm"],
    ["file://localhost/tmp/a.wasm", "/tmp/a.wasm"],
    ["file://nas/share/app/a.wasm", "//nas/share/app/a.wasm"],
  ])("converts %s", (input, expected) => {
    expect(fileUrlToPath(input)).toBe(expected);
    expect(fileUrlToPath(new URL(input))).toBe(expected);
  });

  it("leaves http(s) URLs and plain paths untouched", () => {
    expect(fileUrlToPath("https://example.test/a.wasm")).toBe("https://example.test/a.wasm");
    expect(fileUrlToPath("/wasm/a.wasm")).toBe("/wasm/a.wasm");
    expect(fileUrlToPath(new URL("https://example.test/a.wasm"))).toBe("https://example.test/a.wasm");
  });
});
