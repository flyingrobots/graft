import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [full] : [];
  });
}

function specifiers(file: string): string[] {
  const text = fs.readFileSync(file, "utf8");
  const found = text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g);
  return [...found].map((m) => m[1] ?? "");
}

describe("the fake host is test infrastructure only", () => {
  it("is imported by no module under src, so no shipped entry point reaches it", () => {
    const files = sourceFiles(path.join(root, "src"));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter((file) =>
      specifiers(file).some((spec) => {
        if (!spec.startsWith(".")) return spec.includes("echo-host") && spec.includes("test");
        const resolved = path.resolve(path.dirname(file), spec);
        return resolved.startsWith(path.join(root, "test"));
      }),
    );
    expect(offenders.map((f) => path.relative(root, f))).toEqual([]);
  });

  it("is outside the build and the published package", () => {
    const build = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.build.json"), "utf8")) as { include: string[] };
    expect(build.include).toEqual(["src"]);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { files: string[] };
    expect(pkg.files.some((entry) => entry.startsWith("test"))).toBe(false);
  });

  it("detects an import of test support from src (the check can fail)", () => {
    const scratch = fs.mkdtempSync(path.join(root, "node_modules", ".echo-host-probe-"));
    try {
      const file = path.join(scratch, "leak.ts");
      fs.writeFileSync(file, 'import { FakeHost } from "../../test/support/echo-host/fake-host.js";\n');
      expect(specifiers(file).some((s) => path.resolve(scratch, s).startsWith(path.join(root, "test")))).toBe(true);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
