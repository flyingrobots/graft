import { describe, expect, it } from "vitest";
import { collectSyntaxSpans } from "../../../src/browser/index.js";
import { parseStructuredTree } from "../../../src/parser/runtime.js";
import { createStructuredBuffer } from "../../../src/api/index.js";

const RUST_FIXTURE = `// adds two numbers
use std::fmt;

pub struct Point { x: i32, y: i32 }

fn add(a: i32, b: i32) -> i32 {
    let msg = "sum";
    a + b
}
`;

describe("syntax span parity on a Rust fixture", () => {
  it("collectSyntaxSpans equals StructuredBuffer.syntaxSpans spans", () => {
    const tree = parseStructuredTree("rust", RUST_FIXTURE);
    const buffer = createStructuredBuffer("fixture.rs", RUST_FIXTURE);
    try {
      const direct = collectSyntaxSpans(tree.root, undefined, "rust");
      expect(direct.length).toBeGreaterThan(0);
      expect(direct).toEqual(buffer.syntaxSpans().spans);
      // Pinned expectations, so a classification regression cannot hide behind shared code.
      const pairs = direct.map((span) => `${span.className}:${span.text}`);
      expect(pairs).toEqual(expect.arrayContaining(["variable:std", "type:Point", "punctuation:;"]));
    } finally {
      tree.delete();
      buffer.dispose();
    }
  });
});
