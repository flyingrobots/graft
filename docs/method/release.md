# Release

Releases happen when externally meaningful behavior changes.

## Shaped Release

A shaped release is not just a tag plus a changelog edit. It is a
deliberate packet that says what is shipping, why this version number is
correct, which users benefit, and what they need to do next.

Required release artifacts:

- `docs/method/releases/vX.Y.Z/release.md`
  Internal release design and acceptance packet. It defines:
  - included shipped cycles or externally meaningful changes
  - hills advanced by the release
  - sponsored users affected and how they are helped
  - why this exact version number is justified
  - whether migration guidance is required
- `docs/method/releases/vX.Y.Z/verification.md`
  Internal release witness. It records discovery, pre-flight
  validation, tag/publish evidence, and direct verification of delivery.
- `docs/releases/vX.Y.Z.md`
  User-facing release notes and migration guide.
- `CHANGELOG.md`
  Historical ledger of externally meaningful behavior.

`CHANGELOG.md` remains the ledger. The user-facing guided release
surface lives in `docs/releases/`.

## When to release

- New commands or tools → release
- New public root-package exports or changed documented API behavior →
  release
- Policy changes that affect agent behavior → release
- Bug fixes → release
- Internal refactors with no behavior change → no release
- Documentation-only changes → no release

## Scope

Releases aggregate shipped work. They do not require
`docs/method/backlog/<version>/` directories, and release prep does not
move backlog items by version by default. Backlog lanes stay about
priority and scope, not release ceremony.

A versioned backlog lane may exist when it is explicitly used for
pre-release scope formation. In that case it is a shaped candidate lane,
not a release artifact, publish plan, or substitute for
`docs/method/releases/vX.Y.Z/release.md`.

The release design names and justifies the intended version before
tagging. Commit history, diff inspection, and validation can support or
challenge that judgment during pre-flight, but they do not silently own
the decision by themselves.

## Version strategy

Semantic versioning. All packages in the monorepo (if it becomes one)
version in lock step.

- **Major**: breaking changes to the command surface, policy defaults,
  MCP protocol, or documented public API exports/types/semantics.
- **Minor**: new commands, new reason codes, new policy options, new
  public root exports, or additive public API fields/options.
- **Patch**: bug fixes, performance improvements, hardening.

## Prereleases

A prerelease (for example `0.15.0-alpha.0`) uses the same tag-driven flow from
`main`. The tag `v0.15.0-alpha.0` must match `package.json`. The workflow
publishes it under the dist-tag named by its first prerelease identifier when
that is `alpha`, `beta`, `rc`, `canary`, `dev`, `next`, `nightly`, `preview` or
`snapshot`, and under `next` otherwise and marks
the GitHub release as a prerelease, so `latest` never moves. Verify with
`npm view @flyingrobots/graft dist-tags --json`: the prerelease tag points at
the new version and `latest` is unchanged. Consumers pin the exact version.

## Default

- Not every cycle is a release.
- Every cycle still updates the living docs honestly.
- Every release still needs a user-facing explanation, not just a
  ledger entry.
- `README.md` should point at durable release surfaces, not accumulate
  per-version sediment.

## Three-surface posture gate

Every release must preserve truthful posture across Graft’s three
official entry points:

- API
- CLI
- MCP

That means release review must treat these artifacts as a gate, not as
optional supporting docs:

- `docs/three-surface-capability-matrix.md`
- `docs/public-api.md`
- the capability registry in `src/contracts/capabilities.ts`

If any of those disagree, release is not ready. API is not exempt from
this review just because it is in-process.

## Sequence

1. Shape the release in `docs/method/releases/vX.Y.Z/release.md`.
2. Accept the release scope and version justification before tagging.
3. Draft the user-facing release notes in `docs/releases/vX.Y.Z.md`.
4. Run the sequential pre-flight in `docs/method/release-runbook.md`,
   including the three-surface posture gate.
5. Dogfood: sanity-check graft against itself before tagging.
6. Merge the release branch to `main`, tag the release commit on
   `main`, push the tag, and let the tag-triggered release workflow
   create the GitHub Release and publish to npm.
7. Ship sync repo-level surfaces that the release changed.

## Pre-1.0

Until 1.0, the command surface and policy defaults may change between
minor versions, and the documented public API may also change between
minor versions. Pin exact versions if stability matters. Breaking API
changes must still be called out explicitly in the release packet and
user-facing notes.
