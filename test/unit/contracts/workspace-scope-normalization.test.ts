import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  normalizeScopeDescriptor,
  type ScopeDescriptor,
} from "../../../src/contracts/workspace-scope.js";

interface VectorFile {
  readonly scopeRelationVectors: readonly { readonly a: unknown; readonly b: unknown }[];
  readonly stableViewVectors: readonly { readonly canonicalPreimage: readonly unknown[] }[];
  readonly trackingScopeVectors: readonly { readonly canonicalPreimage: readonly unknown[] }[];
}

const vectors = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../../schemas/graft-workspace-store-slice0.vectors.json"), "utf8"),
) as VectorFile;

function ok(input: unknown): ScopeDescriptor {
  const result = normalizeScopeDescriptor(input);
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
  return result.scope;
}

function reason(input: unknown): string {
  const result = normalizeScopeDescriptor(input);
  if (result.ok) throw new Error("expected rejection");
  return result.reason;
}

const base = { root: "docs/", include: ["**/*"], exclude: [] as string[] };

// Deterministic generator (mulberry32) so property failures reproduce.
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = ["a", "b", "Z", "é", "日", "-", "_", ".", "x y", "*", "**", "?", "e\u0301", "..", ".", "", "\\", "\0", "\n"];

const VALID = ["a", "b", "Z", "é", "日", "-", "_", "x y", "*", "**", "?", "\u{1F600}"];

function randomValidPath(next: () => number): string {
  const n = 1 + Math.floor(next() * 4);
  const segs: string[] = [];
  for (let i = 0; i < n; i += 1) segs.push(VALID[Math.floor(next() * VALID.length)] ?? "a");
  return segs.join("/");
}

function randomPath(next: () => number): string {
  const n = Math.floor(next() * 5);
  const segs: string[] = [];
  for (let i = 0; i < n; i += 1) segs.push(ALPHABET[Math.floor(next() * ALPHABET.length)] ?? "a");
  return segs.join("/") + (next() < 0.3 ? "/" : "");
}

describe("scope normalization: G0 contract vectors", () => {
  it("accepts every contract scope unchanged (already canonical)", () => {
    const scopes = [
      ...vectors.scopeRelationVectors.flatMap((v) => [v.a, v.b]),
      vectors.stableViewVectors[0]?.canonicalPreimage[3],
      vectors.trackingScopeVectors[0]?.canonicalPreimage[2],
    ];
    expect(scopes.length).toBeGreaterThan(4);
    for (const scope of scopes) {
      expect(ok(scope)).toEqual(scope);
    }
  });
});

describe("scope normalization: canonical form", () => {
  it("canonicalizes the root to a slash-terminated relative path", () => {
    expect(ok({ ...base, root: "docs" }).root).toBe("docs/");
    expect(ok({ ...base, root: "docs/api" }).root).toBe("docs/api/");
    expect(ok({ ...base, root: "" }).root).toBe("");
  });

  it("orders and deduplicates rules deterministically by UTF-8 byte order", () => {
    const a = ok({ root: "", include: ["z/**", "a/**", "a/**", "é/**", "Z/**"], exclude: ["b", "a"] });
    expect(a.include).toEqual(["Z/**", "a/**", "z/**", "é/**"]);
    expect(a.exclude).toEqual(["a", "b"]);
  });

  it("orders astral characters after BMP characters above U+E000 (bytes, not UTF-16)", () => {
    const a = ok({ root: "", include: ["\u{1F600}", "\uFF5E"], exclude: [] });
    expect(a.include).toEqual(["\uFF5E", "\u{1F600}"]);
  });

  it("treats case as significant: differently cased roots stay distinct", () => {
    expect(ok({ ...base, root: "Docs/" }).root).not.toBe(ok(base).root);
  });

  it("property: normalization is idempotent and independent of rule order", () => {
    const next = rng(113);
    let accepted = 0;
    for (let i = 0; i < 3000; i += 1) {
      const input = {
        root: randomValidPath(next).replaceAll(/[*?]/g, "q"),
        include: [randomValidPath(next), randomValidPath(next), randomValidPath(next)],
        exclude: [randomValidPath(next), randomValidPath(next)],
      };
      const first = normalizeScopeDescriptor(input);
      if (!first.ok) continue;
      accepted += 1;
      expect(ok(first.scope)).toEqual(first.scope);
      const shuffled = {
        root: input.root,
        include: [...input.include].reverse(),
        exclude: [...input.exclude].reverse(),
      };
      expect(ok(shuffled)).toEqual(first.scope);
    }
    expect(accepted).toBeGreaterThan(50);
  });

  it("property: every accepted scope is relative, slash-only, NFC and free of dot segments", () => {
    const next = rng(7);
    for (let i = 0; i < 3000; i += 1) {
      const result = normalizeScopeDescriptor({
        root: randomPath(next),
        include: [randomPath(next), randomPath(next)],
        exclude: [randomPath(next)],
      });
      if (!result.ok) continue;
      const all = [result.scope.root, ...result.scope.include, ...result.scope.exclude];
      for (const p of all) {
        expect(p.startsWith("/")).toBe(false);
        expect(p).not.toMatch(/[\\\0\n]/);
        expect(p.normalize("NFC")).toBe(p);
        for (const seg of p.split("/").filter((_, idx, arr) => !(idx === arr.length - 1 && p === ""))) {
          if (p.endsWith("/") && seg === "") continue;
          expect(seg === "." || seg === ".." ).toBe(false);
        }
      }
    }
  });
});

describe("scope normalization: rejects malformed input", () => {
  it.each([
    ["absolute root", { ...base, root: "/etc/" }],
    ["windows drive root", { ...base, root: "C:/x/" }],
    ["UNC root", { ...base, root: "//host/share/" }],
    ["parent segment in root", { ...base, root: "docs/../src/" }],
    ["dot segment in root", { ...base, root: "docs/./api/" }],
    ["empty segment in root", { ...base, root: "docs//api/" }],
    ["backslash separator", { ...base, root: "docs\\api/" }],
    ["NUL in root", { ...base, root: "docs\0/" }],
    ["control character in root", { ...base, root: "do\ncs/" }],
    ["glob metacharacter in root", { ...base, root: "docs/*/" }],
    ["non-NFC root", { ...base, root: "e\u0301/" }],
    ["lone surrogate", { ...base, root: "\uD800/" }],
    ["absolute include", { ...base, include: ["/abs/**"] }],
    ["traversal include", { ...base, include: ["../x/**"] }],
    ["traversal exclude", { ...base, exclude: ["a/../../b"] }],
    ["NUL in rule", { ...base, include: ["a\0b"] }],
    ["empty rule", { ...base, include: [""] }],
    ["empty include set", { ...base, include: [] }],
    ["partial globstar segment", { ...base, include: ["a**b"] }],
    ["non-NFC rule", { ...base, exclude: ["e\u0301"] }],
    ["unknown key", { ...base, extra: 1 }],
    ["missing key", { root: "docs/", include: ["**/*"] }],
    ["non-string rule", { ...base, include: [1] }],
    ["non-array include", { ...base, include: "**/*" }],
    ["null", null],
    ["string", "docs/"],
    ["array", []],
    ["over-long path", { ...base, root: `${"a".repeat(5000)}/` }],
  ])("rejects %s", (_name, input) => {
    expect(reason(input)).toEqual(expect.any(String));
  });

  it("never throws on arbitrary values", () => {
    const next = rng(99);
    for (let i = 0; i < 2000; i += 1) {
      const junk = [randomPath(next), null, 3, {}, [randomPath(next)], undefined][Math.floor(next() * 6)];
      expect(() => normalizeScopeDescriptor({ root: junk, include: [junk], exclude: junk })).not.toThrow();
      expect(() => normalizeScopeDescriptor(junk)).not.toThrow();
    }
  });
});
