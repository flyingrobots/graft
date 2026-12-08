import type { BufferPoint, BufferRange, StructuredBuffer } from "../../src/browser/index.js";

/** The single-buffer API surface the browser entry must share with the Node one. */
export interface ParityApi {
  createStructuredBuffer(path: string, content: string): StructuredBuffer;
  createProjectionBundle(path: string, content: string, options?: { viewport?: BufferRange }): unknown;
}

export const PARITY_FIXTURES: readonly { readonly path: string; readonly content: string }[] = [
  {
    path: "fixture.rs",
    content: `// adds two numbers
use std::fmt;

pub struct Point { x: i32, y: i32 }

fn add(a: i32, b: i32) -> i32 {
    let msg = "sum";
    a + b
}
`,
  },
  {
    path: "fixture.ts",
    content: `// greeter
export class Greeter {
  greet(name: string): string {
    return \`hello \${name}\`;
  }
}

export function twice(n: number): number {
  return n * 2;
}
`,
  },
  { path: "broken.ts", content: "export function oops( {\n  return 1;\n" },
  { path: "fixture.py", content: "def add(a, b):\n    # sum\n    return a + b\n" },
  { path: "fixture.json", content: '{"name": "graft", "n": 1, "ok": true}\n' },
  { path: "notes.unknownext", content: "plain text\n" },
];

const ORIGIN: BufferPoint = { row: 0, column: 0 };
const VIEWPORT: BufferRange = { start: { row: 1, column: 0 }, end: { row: 4, column: 0 } };

/** Run every single-buffer API on every fixture; the result is plain JSON data. */
export function runParityScenario(api: ParityApi): unknown[] {
  return PARITY_FIXTURES.map((fixture): unknown => {
    const buffer = api.createStructuredBuffer(fixture.path, fixture.content);
    const next = api.createStructuredBuffer(fixture.path, `${fixture.content}\n`);
    try {
      return JSON.parse(JSON.stringify({
        path: fixture.path,
        outline: buffer.outline(),
        syntaxSpans: buffer.syntaxSpans(),
        syntaxSpansViewport: buffer.syntaxSpans({ viewport: VIEWPORT }),
        diagnostics: buffer.diagnostics(),
        nodeAt: buffer.nodeAt(ORIGIN),
        injections: buffer.injections(),
        foldRegions: buffer.foldRegions(),
        projectionBundle: buffer.projectionBundle(),
        selectionExpand: buffer.selectionExpand(ORIGIN),
        symbolOccurrences: buffer.symbolOccurrences({ position: ORIGIN }),
        renamePreview: buffer.renamePreview({ nextName: "renamed", position: ORIGIN }),
        diff: buffer.diff(next),
        semanticSummary: buffer.semanticSummary(next),
        mapRangeTo: buffer.mapRangeTo(next, VIEWPORT),
        createProjectionBundle: api.createProjectionBundle(fixture.path, fixture.content, { viewport: VIEWPORT }),
      }));
    } finally {
      buffer.dispose();
      next.dispose();
    }
  });
}
