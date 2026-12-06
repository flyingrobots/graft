// Conservative scope algebra for the managed workspace store (G2.4).
//
// relateScopes returns a relation only when it is proven; anything it cannot
// prove is "unknown", and "unknown" never authorizes. Proofs are limited to
// root comparison, identical descriptors, and prefix-form scopes (see
// docs/design/SURFACE_g2-4-conservative-scope-algebra.md).

import { normalizeScopeDescriptor, type ScopeDescriptor } from "./workspace-scope.js";

export type ScopeRelation = "equivalent" | "contains" | "contained-by" | "overlaps" | "disjoint" | "unknown";

const GLOB_CHARS = /[*?[\]{}!()|+@]/;

/** Directory prefix ("" or "a/b/") an include rule covers, or null if not a pure prefix rule. */
function rulePrefix(rule: string): string | null {
  if (rule === "**" || rule === "**/*") return "";
  let body: string;
  if (rule.endsWith("/**/*")) body = rule.slice(0, -4);
  else if (rule.endsWith("/**")) body = rule.slice(0, -2);
  else return null;
  if (GLOB_CHARS.test(body)) return null;
  return body;
}

/** The scope as a minimal set of directory prefixes, or null when not in prefix form. */
function prefixSet(scope: ScopeDescriptor): string[] | null {
  if (scope.exclude.length > 0) return null;
  const prefixes = new Set<string>();
  for (const rule of scope.include) {
    const p = rulePrefix(rule);
    if (p === null) return null;
    prefixes.add(scope.root + p);
  }
  const all = [...prefixes];
  return all.filter((p) => !all.some((q) => q !== p && p.startsWith(q))).sort();
}

const covers = (outer: string, inner: string): boolean => inner.startsWith(outer);

function relatePrefixSets(a: readonly string[], b: readonly string[]): ScopeRelation {
  const aCoversB = b.every((p) => a.some((q) => covers(q, p)));
  const bCoversA = a.every((p) => b.some((q) => covers(q, p)));
  if (aCoversB && bCoversA) return "equivalent";
  if (aCoversB) return "contains";
  if (bCoversA) return "contained-by";
  const touch = a.some((p) => b.some((q) => covers(p, q) || covers(q, p)));
  return touch ? "overlaps" : "disjoint";
}

export function relateScopes(left: unknown, right: unknown): ScopeRelation {
  const na = normalizeScopeDescriptor(left);
  const nb = normalizeScopeDescriptor(right);
  if (!na.ok || !nb.ok) return "unknown";
  const a = na.scope;
  const b = nb.scope;
  if (!covers(a.root, b.root) && !covers(b.root, a.root)) return "disjoint";
  if (JSON.stringify(a) === JSON.stringify(b)) return "equivalent";
  const pa = prefixSet(a);
  const pb = prefixSet(b);
  if (pa === null || pb === null) return "unknown";
  return relatePrefixSets(pa, pb);
}

/** True only when the grant provably covers the whole request. */
export function scopeAuthorizes(grant: unknown, request: unknown): boolean {
  const relation = relateScopes(grant, request);
  return relation === "equivalent" || relation === "contains";
}
