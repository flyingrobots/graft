import * as fs from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);

// Count Parser constructions without changing behaviour.
const constructed = vi.hoisted(() => ({ count: 0 }));
vi.mock("web-tree-sitter", async (importOriginal) => {
  const original = await importOriginal<{ default: new () => unknown }>();
  const Original = original.default;
  class CountingParser extends (Original as unknown as new () => object) {
    constructor() {
      super();
      constructed.count += 1;
    }
  }
  return { ...original, default: Object.assign(CountingParser, Original) };
});

describe("parsing a language whose grammar was not supplied", () => {
  it("refuses before allocating a parser, so nothing leaks", async () => {
    vi.resetModules();
    const runtime = await import("../../../src/parser/runtime.js");
    runtime.configureParserWasm({
      runtime: new Uint8Array(fs.readFileSync(require.resolve("web-tree-sitter/tree-sitter.wasm"))),
      languages: { rust: new Uint8Array(fs.readFileSync(require.resolve("tree-sitter-wasms/out/tree-sitter-rust.wasm"))) },
    });
    await runtime.ensureParserReady();

    const before = constructed.count;
    expect(() => runtime.parseStructuredTree("go", "package main\n")).toThrow(runtime.ParserLanguageUnavailableError);
    expect(constructed.count).toBe(before);

    const tree = runtime.parseStructuredTree("rust", "fn a() {}\n");
    expect(constructed.count).toBe(before + 1);
    tree.delete();
  });
});
