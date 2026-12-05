import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  normalizeScopeDescriptor,
  MAX_SCOPE_PATH_BYTES,
  MAX_SCOPE_RULES,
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
    const mostlyValid = (): string => (next() < 0.1 ? randomPath(next) : randomValidPath(next));
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 3000; i += 1) {
      const result = normalizeScopeDescriptor({
        root: mostlyValid().replaceAll(/[*?]/g, "q"),
        include: [mostlyValid(), mostlyValid()],
        exclude: [mostlyValid()],
      });
      if (!result.ok) {
        rejected += 1;
        continue;
      }
      accepted += 1;
      const all = [result.scope.root, ...result.scope.include, ...result.scope.exclude];
      for (const p of all) {
        expect(p.startsWith("/")).toBe(false);
        expect(p).not.toMatch(/[\\\0\n]/);
        expect(p.normalize("NFC")).toBe(p);
        const segments = p === "" ? [] : p.replace(/\/$/, "").split("/");
        expect(segments.every((s) => s !== "" && s !== "." && s !== "..")).toBe(true);
      }
    }
    expect(accepted).toBeGreaterThan(1000);
    expect(rejected).toBeGreaterThan(100);
  });
});

describe("scope normalization: rejects malformed input", () => {
  it.each([
    ["absolute root", { ...base, root: "/etc/" }, "ABSOLUTE_PATH"],
    ["absolute include (distinct from empty segment)", { ...base, include: ["/abs/**"] }, "ABSOLUTE_PATH"],
    ["windows drive root", { ...base, root: "C:/x/" }, "DRIVE_QUALIFIED_PATH"],
    ["drive prefix refuses POSIX c:notes", { ...base, include: ["c:notes"] }, "DRIVE_QUALIFIED_PATH"],
    ["UNC root", { ...base, root: "//host/share/" }, "ABSOLUTE_PATH"],
    ["parent segment in root", { ...base, root: "docs/../src/" }, "DOT_SEGMENT"],
    ["dot segment in root", { ...base, root: "docs/./api/" }, "DOT_SEGMENT"],
    ["empty segment in root", { ...base, root: "docs//api/" }, "EMPTY_SEGMENT"],
    ["backslash separator", { ...base, root: "docs\\api/" }, "BACKSLASH"],
    ["NUL in root", { ...base, root: "docs\0/" }, "CONTROL_CHARACTER"],
    ["control character in root", { ...base, root: "do\ncs/" }, "CONTROL_CHARACTER"],
    ["glob metacharacter in root", { ...base, root: "docs/*/" }, "GLOB_IN_ROOT"],
    ["non-NFC root", { ...base, root: "e\u0301/" }, "NOT_NFC"],
    ["lone surrogate", { ...base, root: "\uD800/" }, "MALFORMED_UNICODE"],
    ["traversal include", { ...base, include: ["../x/**"] }, "DOT_SEGMENT"],
    ["traversal exclude", { ...base, exclude: ["a/../../b"] }, "DOT_SEGMENT"],
    ["C1 control in root", { ...base, root: "do\u0085cs/" }, "C1_CONTROL_CHARACTER"],
    ["C1 control U+009F in rule", { ...base, include: ["a\u009fb"] }, "C1_CONTROL_CHARACTER"],
    ["bidi override in root", { ...base, root: "do\u202Ecs/" }, "BIDI_CONTROL"],
    ["bidi isolate in rule", { ...base, include: ["a\u2067b"] }, "BIDI_CONTROL"],
    ["byte order mark in root", { ...base, root: "\uFEFFdocs/" }, "BYTE_ORDER_MARK"],
    ["byte order mark in exclude", { ...base, exclude: ["a\uFEFF"] }, "BYTE_ORDER_MARK"],
    ["NUL in rule", { ...base, include: ["a\0b"] }, "CONTROL_CHARACTER"],
    ["empty rule", { ...base, include: [""] }, "EMPTY_RULE"],
    ["empty include set", { ...base, include: [] }, "EMPTY_INCLUDE"],
    ["partial globstar segment", { ...base, include: ["a**b"] }, "PARTIAL_GLOBSTAR"],
    ["non-NFC rule", { ...base, exclude: ["e\u0301"] }, "NOT_NFC"],
    ["absolute exclude", { ...base, exclude: ["/abs"] }, "ABSOLUTE_PATH"],
    ["drive-qualified exclude", { ...base, exclude: ["C:/x"] }, "DRIVE_QUALIFIED_PATH"],
    ["empty exclude rule", { ...base, exclude: [""] }, "EMPTY_RULE"],
    ["empty segment in exclude", { ...base, exclude: ["a//b"] }, "EMPTY_SEGMENT"],
    ["partial globstar in exclude", { ...base, exclude: ["a**b"] }, "PARTIAL_GLOBSTAR"],
    ["backslash in exclude", { ...base, exclude: ["a\\b"] }, "BACKSLASH"],
    ["non-string exclude rule", { ...base, exclude: [1] }, "NON_STRING_RULE"],
    ["non-array exclude", { ...base, exclude: "x" }, "NOT_ARRAY"],
    ["root dot only", { ...base, root: "." }, "DOT_SEGMENT"],
    ["root parent only", { ...base, root: ".." }, "DOT_SEGMENT"],
    ["root parent with slash", { ...base, root: "../" }, "DOT_SEGMENT"],
    ["root slash only is absolute", { ...base, root: "/" }, "ABSOLUTE_PATH"],
    ["unknown key", { ...base, extra: 1 }, "BAD_KEYS"],
    ["missing key", { root: "docs/", include: ["**/*"] }, "BAD_KEYS"],
    ["non-string rule", { ...base, include: [1] }, "NON_STRING_RULE"],
    ["non-string root", { ...base, root: 1 }, "NOT_STRING"],
    ["non-array include", { ...base, include: "**/*" }, "NOT_ARRAY"],
    ["null", null, "NOT_OBJECT"],
    ["string", "docs/", "NOT_OBJECT"],
    ["array", [], "NOT_OBJECT"],
  ])("rejects %s", (_name, input, code) => {
    expect(reason(input)).toBe(code);
  });

  it("enforces size limits exactly at the boundary", () => {
    const rules = (n: number): string[] => Array.from({ length: n }, (_, i) => `r${String(i)}`);
    expect(normalizeScopeDescriptor({ ...base, include: rules(MAX_SCOPE_RULES) }).ok).toBe(true);
    expect(reason({ ...base, include: rules(MAX_SCOPE_RULES + 1) })).toBe("TOO_MANY_RULES");
    expect(reason({ ...base, exclude: rules(MAX_SCOPE_RULES + 1) })).toBe("TOO_MANY_RULES");
    const bytes = (n: number): string => "a".repeat(n - 2) + "é"; // é is 2 UTF-8 bytes
    expect(normalizeScopeDescriptor({ ...base, include: [bytes(MAX_SCOPE_PATH_BYTES)] }).ok).toBe(true);
    expect(reason({ ...base, include: [bytes(MAX_SCOPE_PATH_BYTES + 1)] })).toBe("PATH_TOO_LONG");
    // The limit applies to the canonical form, which carries a trailing "/".
    const rootBytes = (n: number): string => "a".repeat(n - 3) + "é/";
    expect(normalizeScopeDescriptor({ ...base, root: rootBytes(MAX_SCOPE_PATH_BYTES) }).ok).toBe(true);
    expect(reason({ ...base, root: rootBytes(MAX_SCOPE_PATH_BYTES + 1) })).toBe("PATH_TOO_LONG");
    expect(reason({ ...base, root: bytes(MAX_SCOPE_PATH_BYTES) })).toBe("PATH_TOO_LONG");
  });

  it("is idempotent at the size limits for root and excludes", () => {
    const roots = [
      "a".repeat(MAX_SCOPE_PATH_BYTES - 1) + "/",
      "a".repeat(MAX_SCOPE_PATH_BYTES - 1),
      "a".repeat(MAX_SCOPE_PATH_BYTES - 2),
      "a".repeat(MAX_SCOPE_PATH_BYTES),
    ];
    for (const root of roots) {
      const first = normalizeScopeDescriptor({ ...base, root });
      if (!first.ok) continue;
      expect(new TextEncoder().encode(first.scope.root).length).toBeLessThanOrEqual(MAX_SCOPE_PATH_BYTES);
      const second = normalizeScopeDescriptor(first.scope);
      expect(second).toEqual(first);
    }
    for (const exclude of ["a".repeat(MAX_SCOPE_PATH_BYTES), "a".repeat(MAX_SCOPE_PATH_BYTES - 1) + "/"]) {
      const first = normalizeScopeDescriptor({ ...base, exclude: [exclude] });
      if (!first.ok) continue;
      expect(normalizeScopeDescriptor(first.scope)).toEqual(first);
    }
    const atLimit = normalizeScopeDescriptor({ ...base, root: "a".repeat(MAX_SCOPE_PATH_BYTES - 1) });
    expect(atLimit.ok).toBe(true);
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
