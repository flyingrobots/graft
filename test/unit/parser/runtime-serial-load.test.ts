import { describe, expect, it, vi } from "vitest";

// Observe grammar loads without changing them.
const loads = vi.hoisted(() => ({ active: 0, peak: 0, total: 0 }));
vi.mock("web-tree-sitter", async (importOriginal) => {
  const original = await importOriginal<{ default: { Language: { load: (input: unknown) => Promise<unknown> } } }>();
  const Parser = original.default;
  const realLoad = Parser.Language.load.bind(Parser.Language);
  Parser.Language.load = async (input: unknown) => {
    loads.active += 1;
    loads.total += 1;
    loads.peak = Math.max(loads.peak, loads.active);
    try {
      return await realLoad(input);
    } finally {
      loads.active -= 1;
    }
  };
  return original;
});

describe("loading the bundled grammars", () => {
  // web-tree-sitter 0.20.8 races when grammars load concurrently on Node 20.11
  // ("bad export type for tree_sitter_<lang>_external_scanner_create").
  it("loads one grammar at a time, and every language once", async () => {
    vi.resetModules();
    const runtime = await import("../../../src/parser/runtime.js");
    const { SUPPORTED_LANGS } = await import("../../../src/parser/lang.js");
    await runtime.ensureParserReady();

    expect(loads.total).toBe(SUPPORTED_LANGS.length);
    expect(loads.peak).toBe(1);
    for (const lang of SUPPORTED_LANGS) {
      expect(() => runtime.parseStructuredTree(lang, "")).not.toThrow();
    }
  });
});
