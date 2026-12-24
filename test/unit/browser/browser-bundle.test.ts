import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import packageJson from "../../../package.json";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const FORBIDDEN_PACKAGES = [
  "@flyingrobots/bijou",
  "@flyingrobots/bijou-node",
  "@git-stunts/git-warp",
  "@git-stunts/plumbing",
  "@modelcontextprotocol/sdk",
  "tree-sitter-wasms",
  "tree-sitter-graphql-grammar-wasm",
];

// web-tree-sitter 0.20.x contains Emscripten `require("fs")` / `require("path")`
// calls behind an ENVIRONMENT_IS_NODE guard; a browser bundler stubs them.
const GUARDED_BY_WEB_TREE_SITTER = new Set(["fs", "path"]);

describe("browser entry point bundle", () => {
  it("bundles for platform 'browser' with no Node-only inputs", async () => {
    const result = await build({
      entryPoints: [path.join(ROOT, "src/browser/index.ts")],
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      metafile: true,
      logLevel: "silent",
      external: [...GUARDED_BY_WEB_TREE_SITTER],
    });

    expect(result.errors).toEqual([]);
    const inputs = Object.keys(result.metafile.inputs);
    for (const forbidden of FORBIDDEN_PACKAGES) {
      expect(inputs.filter((input) => input.includes(`/node_modules/${forbidden}/`)
        || input.startsWith(`node_modules/${forbidden}/`))).toEqual([]);
    }
    expect(inputs.some((input) => input.includes("web-tree-sitter"))).toBe(true);

    const externalImports = Object.entries(result.metafile.inputs).flatMap(([file, input]) =>
      input.imports.filter((imported) => imported.external).map((imported) => ({ file, path: imported.path })));
    for (const imported of externalImports) {
      expect(GUARDED_BY_WEB_TREE_SITTER.has(imported.path)).toBe(true);
      expect(imported.file).toContain("web-tree-sitter");
    }
    expect(externalImports.some((imported) => imported.path.startsWith("node:"))).toBe(false);
  });

  it("is declared as a package subpath export with types", () => {
    expect(packageJson.exports["./browser"]).toEqual({
      types: "./dist/browser/index.d.ts",
      import: "./dist/browser/index.js",
    });
  });
});
