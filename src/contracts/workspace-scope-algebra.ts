export type ScopeRelation = "equivalent" | "contains" | "contained-by" | "overlaps" | "disjoint" | "unknown";

export function relateScopes(_a: unknown, _b: unknown): ScopeRelation {
  return "unknown";
}

export function scopeAuthorizes(_grant: unknown, _request: unknown): boolean {
  return false;
}
