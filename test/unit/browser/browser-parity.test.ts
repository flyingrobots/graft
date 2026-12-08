import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createProjectionBundle, createStructuredBuffer } from "../../../src/api/index.js";
import { ensureParserReady } from "../../../src/parser/runtime.js";
import { PARITY_FIXTURES, runParityScenario } from "../../support/browser-parity-scenario.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

interface ChildReport {
  readyBefore: boolean;
  missingLanguage: { reason: string | null; spans: number };
  fixtures: number;
  results: unknown[];
}

function runBrowserEntryInFreshProcess(): ChildReport {
  const stdout = execFileSync(
    process.execPath,
    ["--import", "tsx", path.join(ROOT, "test/support/browser-parity-child.ts")],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as ChildReport;
}

describe("browser entry parity with the existing API", () => {
  const child = runBrowserEntryInFreshProcess();

  it("returns identical results for every single-buffer API, from injected wasm bytes", async () => {
    await ensureParserReady();
    const expected = runParityScenario({ createStructuredBuffer, createProjectionBundle });

    expect(child.readyBefore).toBe(false);
    expect(child.fixtures).toBe(PARITY_FIXTURES.length);
    expect(child.results).toEqual(expected);
  });

  it("produces the expected Rust syntax classes through the browser entry", () => {
    const rust = child.results[0] as { syntaxSpans: { spans: { className: string; text: string }[] } };
    const pairs = rust.syntaxSpans.spans.map((span) => `${span.className}:${span.text}`);
    expect(pairs).toEqual(expect.arrayContaining([
      "variable:std",
      "type:Point",
      "punctuation:;",
    ]));
  });

  it("reports a language whose wasm was not injected as unsupported, without throwing", () => {
    expect(child.missingLanguage).toEqual({ reason: "UNSUPPORTED_LANGUAGE", spans: 0 });
  });
});
