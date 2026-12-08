import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createStructuredBuffer } from "../../../src/api/index.js";
import { collectSyntaxSpans } from "../../../src/browser/index.js";
import { parseStructuredTree } from "../../../src/parser/runtime.js";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/syntax-classes");
const read = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), "utf8");

function pairs(file: string): string[] {
  const buffer = createStructuredBuffer(file, read(file));
  try {
    return buffer.syntaxSpans().spans.map((span) => `${span.className}:${span.text}`);
  } finally {
    buffer.dispose();
  }
}

describe("Rust syntax classes", () => {
  let rust: string[] = [];
  beforeAll(() => {
    rust = pairs("sample.rs");
  });

  it("classifies line, block and doc comments", () => {
    expect(rust).toEqual(expect.arrayContaining([
      "comment:// line comment",
      "comment:/* block comment */",
      "comment:/// doc comment",
    ]));
  });

  it("classifies string, raw string and char literals as strings", () => {
    expect(rust).toEqual(expect.arrayContaining(['string:"hello"', "string:'x'", 'string:r#"raw"#']));
  });

  it("classifies integer and float literals as numbers", () => {
    expect(rust).toEqual(expect.arrayContaining(["number:42", "number:1.5"]));
  });

  it("classifies keywords", () => {
    for (const keyword of ["fn", "let", "pub", "struct", "enum", "trait", "impl", "use", "if", "return", "self", "true"]) {
      expect(rust, keyword).toContain(`keyword:${keyword}`);
    }
  });

  it("classifies function names, type names and fields", () => {
    expect(rust).toEqual(expect.arrayContaining([
      "function:add",
      "function:area",
      "type:Point",
      "type:Shape",
      "type:Area",
      "type:i32",
      "property:x",
    ]));
  });

  it("does not classify the contents of a comment or string a second time", () => {
    expect(rust.filter((entry) => entry.includes("hello"))).toEqual(['string:"hello"']);
    expect(rust.filter((entry) => entry.includes("line comment"))).toEqual(["comment:// line comment"]);
  });
});

describe("Python syntax classes", () => {
  it("classifies comments, strings, numbers and keywords", () => {
    const python = pairs("sample.py");
    expect(python).toEqual(expect.arrayContaining(["comment:# line comment", 'string:"hello"', "number:2.5", "number:42"]));
    for (const keyword of ["def", "class", "import", "if", "return", "is", "not", "and", "None"]) {
      expect(python, keyword).toContain(`keyword:${keyword}`);
    }
  });
});

describe("Go syntax classes", () => {
  it("classifies comments, strings, numbers and keywords", () => {
    const go = pairs("sample.go");
    expect(go).toEqual(expect.arrayContaining([
      "comment:// line comment",
      "comment:/* block comment */",
      'string:"hello"',
      "string:'x'",
      "number:42",
      "number:0",
      "number:1.5",
    ]));
    for (const keyword of ["package", "import", "func", "type", "struct", "if", "return"]) {
      expect(go, keyword).toContain(`keyword:${keyword}`);
    }
  });
});

describe("TypeScript syntax classes stay unchanged", () => {
  it("matches the spans recorded before the Rust change", () => {
    const buffer = createStructuredBuffer("sample.ts", read("sample.ts"));
    try {
      const actual = buffer.syntaxSpans().spans.map((span) => [span.className, span.text, span.range.start.row, span.range.start.column]);
      expect(actual).toEqual(JSON.parse(read("sample.ts.spans.json")));
    } finally {
      buffer.dispose();
    }
  });
});

describe("Other grammars keep the spans recorded before the Rust, Python and Go change", () => {
  // edge.ts holds constructs whose keywords other grammars gained (`true`, `is`,
  // `declare global`, `with`); edge.json holds `true`. Both were recorded from the
  // merge-base, so a keyword added for one language cannot leak into these.
  it.each(["edge.ts", "edge.json"])("%s", (file) => {
    const buffer = createStructuredBuffer(file, read(file));
    try {
      const actual = buffer.syntaxSpans().spans.map((span) => [span.className, span.text, span.range.start.row, span.range.start.column]);
      expect(actual).toEqual(JSON.parse(read(`${file}.spans.json`)));
    } finally {
      buffer.dispose();
    }
  });
});

describe("language argument", () => {
  it("treats an unknown or inherited property name as no language", () => {
    const buffer = createStructuredBuffer("sample.ts", read("sample.ts"));
    try {
      const expected = buffer.syntaxSpans().spans;
      const tree = parseStructuredTree("ts", read("sample.ts"));
      try {
        for (const lang of ["constructor", "__proto__", "toString", "cobol"]) {
          expect(collectSyntaxSpans(tree.root, undefined, lang), lang).toEqual(expected);
        }
      } finally {
        tree.delete();
      }
    } finally {
      buffer.dispose();
    }
  });
});
