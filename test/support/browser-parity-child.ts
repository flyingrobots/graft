// Run in a fresh process: loads ONLY the browser entry, with caller-injected wasm bytes.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import {
  configureParserWasm,
  createProjectionBundle,
  createStructuredBuffer,
  ensureParserReady,
  isParserReady,
} from "../../src/browser/index.js";
import { runParityScenario, PARITY_FIXTURES } from "./browser-parity-scenario.js";

const require = createRequire(import.meta.url);
const bytes = (specifier: string): Uint8Array => new Uint8Array(readFileSync(require.resolve(specifier)));

configureParserWasm({
  runtime: bytes("web-tree-sitter/tree-sitter.wasm"),
  languages: {
    rust: bytes("tree-sitter-wasms/out/tree-sitter-rust.wasm"),
    ts: bytes("tree-sitter-wasms/out/tree-sitter-typescript.wasm"),
    python: bytes("tree-sitter-wasms/out/tree-sitter-python.wasm"),
    json: bytes("tree-sitter-wasms/out/tree-sitter-json.wasm"),
  },
});
const readyBefore = isParserReady();
await ensureParserReady();

const missing = createStructuredBuffer("main.go", "package main\nfunc main() {}\n");
const missingLanguage = {
  reason: missing.syntaxSpans().reason ?? null,
  spans: missing.syntaxSpans().spans.length,
};
missing.dispose();

process.stdout.write(JSON.stringify({
  readyBefore,
  missingLanguage,
  fixtures: PARITY_FIXTURES.length,
  results: runParityScenario({ createStructuredBuffer, createProjectionBundle }),
}));
