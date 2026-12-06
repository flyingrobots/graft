import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { relateScopes, scopeAuthorizes, type ScopeRelation } from "../../../src/contracts/workspace-scope-algebra.js";

const vectors = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../../schemas/graft-workspace-store-slice0.vectors.json"), "utf8"),
) as { scopeRelationVectors: { case: string; a: unknown; b: unknown; relation: ScopeRelation }[] };

const all = (root: string) => ({ root, include: ["**/*"], exclude: [] as string[] });
const under = (root: string, ...include: string[]) => ({ root, include, exclude: [] as string[] });

const inverse: Record<ScopeRelation, ScopeRelation> = {
  equivalent: "equivalent",
  contains: "contained-by",
  "contained-by": "contains",
  overlaps: "overlaps",
  disjoint: "disjoint",
  unknown: "unknown",
};

describe("relateScopes", () => {
  it.each(vectors.scopeRelationVectors)("agrees with the contract vector $case", (v) => {
    expect(relateScopes(v.a, v.b)).toBe(v.relation);
  });

  it("proves containment and its inverse for nested roots", () => {
    expect(relateScopes(all("docs/"), all("docs/api/"))).toBe("contains");
    expect(relateScopes(all("docs/api/"), all("docs/"))).toBe("contained-by");
    expect(relateScopes(all(""), all("src/"))).toBe("contains");
  });

  it("does not confuse a sibling that shares a name prefix", () => {
    expect(relateScopes(all("a/"), all("ab/"))).toBe("disjoint");
  });

  it("treats spelling variants of the whole-root rule as equivalent", () => {
    expect(relateScopes(under("docs/", "**"), all("docs/"))).toBe("equivalent");
  });

  it("decides prefix-form scopes by their effective directories", () => {
    expect(relateScopes(all("docs/"), under("", "docs/**"))).toBe("equivalent");
    expect(relateScopes(under("", "docs/**", "src/**"), all("docs/api/"))).toBe("contains");
    expect(relateScopes(under("", "docs/**", "src/**"), under("", "docs/**", "test/**"))).toBe("overlaps");
    expect(relateScopes(under("", "docs/**"), under("", "src/**"))).toBe("disjoint");
    expect(relateScopes(under("", "docs/**"), under("", "docs/**", "src/**"))).toBe("contained-by");
  });

  it("is disjoint for disjoint roots whatever the rules are", () => {
    const hairy = { root: "docs/", include: ["**/*.{md,mdx"], exclude: ["x/[a"] };
    expect(relateScopes(hairy, all("src/"))).toBe("disjoint");
  });

  it("is equivalent for identical descriptors even with opaque rules", () => {
    const s = { root: "", include: ["**/*.ts"], exclude: ["src/private/**"] };
    expect(relateScopes(s, { ...s })).toBe("equivalent");
  });

  it("returns unknown when excludes or globs are involved and roots are comparable", () => {
    const ex = { root: "docs/", include: ["**/*"], exclude: ["docs/secret/**"] };
    expect(relateScopes(ex, all("docs/"))).toBe("unknown");
    expect(relateScopes(all("docs/"), ex)).toBe("unknown");
    expect(relateScopes(under("docs/", "**/*.md"), all("docs/"))).toBe("unknown");
    expect(relateScopes(under("", "docs/*/x/**"), all("docs/"))).toBe("unknown");
  });

  it("fails closed on input that does not normalize", () => {
    expect(relateScopes({ root: "../x", include: ["**"], exclude: [] }, all(""))).toBe("unknown");
    expect(relateScopes(null, all(""))).toBe("unknown");
    expect(relateScopes(all(""), { root: "", include: [], exclude: [] })).toBe("unknown");
  });

  it("never returns a relation that its swap contradicts", () => {
    const pool = [
      all(""), all("docs/"), all("docs/api/"), all("src/"), under("", "docs/**"),
      under("", "docs/**", "src/**"), under("docs/", "**/*.md"),
      { root: "docs/", include: ["**/*"], exclude: ["docs/x/**"] },
    ];
    for (const a of pool) for (const b of pool) {
      expect(relateScopes(b, a)).toBe(inverse[relateScopes(a, b)]);
    }
  });
});

describe("scopeAuthorizes", () => {
  it("grants only on proven equivalence or containment", () => {
    expect(scopeAuthorizes(all("docs/"), all("docs/api/"))).toBe(true);
    expect(scopeAuthorizes(all("docs/"), all("docs/"))).toBe(true);
    expect(scopeAuthorizes(all("docs/api/"), all("docs/"))).toBe(false);
    expect(scopeAuthorizes(under("", "docs/**", "src/**"), under("", "docs/**", "test/**"))).toBe(false);
    expect(scopeAuthorizes(all("docs/"), all("src/"))).toBe(false);
  });

  it("denies when the relation is unknown", () => {
    const ex = { root: "", include: ["**/*"], exclude: ["src/private/**"] };
    expect(scopeAuthorizes(ex, all("docs/"))).toBe(false);
    expect(scopeAuthorizes(all(""), ex)).toBe(false);
    expect(scopeAuthorizes(all(""), "not a scope")).toBe(false);
  });

  it.each(["+(a)/**", "@(a|b)/**", "?(a)/**", "!(a)/**", "*(a)/**", "(a)/**", "a|b/**", "a+/**", "@a/**", "a(b/**", "a)b/**"])(
    "does not read the extglob rule %s as a literal directory",
    (rule) => {
      expect(relateScopes(under("", rule), under("", "aa/**"))).toBe("unknown");
      expect(relateScopes(under("", "aa/**"), under("", rule))).toBe("unknown");
    },
  );

  it("pins one relation directly in both argument orders", () => {
    const outer = all("docs/");
    const inner = all("docs/api/");
    expect(relateScopes(outer, inner)).toBe("contains");
    expect(relateScopes(inner, outer)).toBe("contained-by");
    expect(scopeAuthorizes(outer, inner)).toBe(true);
    expect(scopeAuthorizes(inner, outer)).toBe(false);
  });
});
