// Install the packed tarball into a clean project and prove the parser starts
// from the root entry and from `./browser` (injected wasm bytes). Run it on
// every supported Node: grammar loading raced on Node 20.11 (graft#559).
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(path.join(tmpdir(), "graft-packed-"));
const run = (cmd: string, args: string[], cwd: string): string => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

run("pnpm", ["pack", "--pack-destination", work], root);
const tarball = run("node", ["-e", "console.log(require('fs').readdirSync(process.argv[1]).find(f=>f.endsWith('.tgz')))", work], root).trim();
const project = path.join(work, "project");
run("mkdir", ["-p", project], work);
writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "packed-check", private: true, type: "module" }));
run("npm", ["install", "--no-audit", "--no-fund", path.join(work, tarball)], project);

// Two processes: configureParserWasm is refused once the runtime has started.
const prelude = `
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const bytes = (id) => new Uint8Array(readFileSync(require.resolve(id)));
const t0 = performance.now();
const done = (entry, ready) => console.log(JSON.stringify({ node: process.version, entry, ready, ms: Math.round(performance.now() - t0) }));
`;
writeFileSync(path.join(project, "root.mjs"), prelude + `
const graft = await import("@flyingrobots/graft");
await graft.ensureParserReady();
done("root", graft.isParserReady());
`);
writeFileSync(path.join(project, "browser.mjs"), prelude + `
const graft = await import("@flyingrobots/graft/browser");
graft.configureParserWasm({
  runtime: bytes("web-tree-sitter/tree-sitter.wasm"),
  languages: {
    ts: bytes("tree-sitter-wasms/out/tree-sitter-typescript.wasm"),
    tsx: bytes("tree-sitter-wasms/out/tree-sitter-tsx.wasm"),
    js: bytes("tree-sitter-wasms/out/tree-sitter-javascript.wasm"),
    rust: bytes("tree-sitter-wasms/out/tree-sitter-rust.wasm"),
    python: bytes("tree-sitter-wasms/out/tree-sitter-python.wasm"),
    go: bytes("tree-sitter-wasms/out/tree-sitter-go.wasm"),
    json: bytes("tree-sitter-wasms/out/tree-sitter-json.wasm"),
    toml: bytes("tree-sitter-wasms/out/tree-sitter-toml.wasm"),
    yaml: bytes("tree-sitter-wasms/out/tree-sitter-yaml.wasm"),
    graphql: bytes("tree-sitter-graphql-grammar-wasm/grammar.wasm"),
  },
});
await graft.ensureParserReady();
done("browser", graft.isParserReady());
`);
for (const entry of ["root.mjs", "browser.mjs"]) {
  console.log(run("node", [entry], project).trim());
}
