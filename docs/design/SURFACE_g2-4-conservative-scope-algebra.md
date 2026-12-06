# G2.4 - Conservative scope algebra

Issue: flyingrobots/graft#114. Contract: the "Scope Algebra" section of
`SURFACE_graft-managed-workspace-store.md`; roadmap row G2.4. Builds on the
G2.3 normalizer in `src/contracts/workspace-scope.ts`.

## Hill

`relateScopes(a, b)` returns one of `equivalent`, `contains`, `contained-by`,
`overlaps`, `disjoint`, `unknown`. A relation is returned only when it is
proven. Everything else is `unknown`, and `unknown` never authorizes.

## Provable forms

A scope is a set of paths: under `root`, matching an include rule, matching no
exclude rule. Only these proofs are made:

1. Either input fails G2.3 normalization: `unknown`.
2. Roots are not prefix-comparable (neither is an ancestor of the other):
   `disjoint`, for any rules, because each scope lies inside its root.
3. Identical canonical descriptors: `equivalent`, for any rules.
4. Both scopes are in prefix form (no excludes; every include is `**`,
   `**/*`, `p/**` or `p/**/*` with `p` a literal path): each is a union of
   directory prefixes (root joined with `p`). Containment, overlap and
   disjointness are then decided exactly by prefix comparison, with the
   trailing `/` making `ab/` and `a/` distinct.
5. Anything else (excludes, glob patterns, mixed forms): `unknown`.

`scopeAuthorizes(grant, request)` is true only for `equivalent` or `contains`.

## Matcher assumptions

The prefix proofs assume the eventual matcher treats `**` and `**/*` as
covering dot-directories (`dot: true`; `**` contains `.git/**`) and compares
path segments case-sensitively (`A/` and `a/` are distinct). If the G2 matcher
uses `dot: false` or folds case, it must change here too, or the algebra must
return `unknown` for those cases. Rules containing any glob or extglob
character (`* ? [ ] { } ! ( ) | + @`) are never read as literal directories and
give `unknown`.

## Non-goals

`subtract`, glob language containment, case folding, and wiring into
authorization consumers (later G2 slices).

## Acceptance

The existing `scopeRelationVectors` hold. `unknown` and `overlaps` and
`contained-by` are covered; prefix boundaries (`ab/` vs `a/`) are covered;
swapping arguments inverts the relation.
