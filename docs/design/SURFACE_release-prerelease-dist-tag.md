---
title: "Release workflow: prerelease dist-tag"
legend: SURFACE
cycle: SURFACE_release-prerelease-dist-tag
---

# Release workflow: prerelease dist-tag

Issue: flyingrobots/graft#550. Needed by the `0.15.0-alpha.0` release (#551).

## Hill

Pushing a tag for a prerelease version publishes it to a non-`latest` npm
dist-tag and marks the GitHub release as a prerelease. `latest` never moves for
a prerelease.

## Decisions

- Pure function `planRelease(version)` in `src/release/release-plan.ts`, run in
  the workflow through `scripts/release-plan.ts`, which prints `key=value` lines
  for `$GITHUB_OUTPUT`. Logic lives in tested code, not in workflow shell.
- Dist-tag: `latest` for a plain version; for a prerelease, the lowercased first
  identifier when it is on an allowlist (`alpha`, `beta`, `rc`, `canary`, `dev`,
  `next`, `nightly`, `preview`, `snapshot`), else `next`. An allowlist, because
  npm refuses a tag that is a valid semver range (`x`, `v1`, `vx`, ...) only at
  publish time, after the GitHub release exists. Invalid
  versions fail the job before anything is published.
- `npm publish` always passes `--tag` explicitly. The release job passes
  `--prerelease` when the plan says so. The version comes from the tag through
  `GITHUB_REF_NAME`, not interpolated into the script text.
- The workflow's existing triggers already accept `v*-*` tags; unchanged.

## Acceptance criteria

- Tag selection for plain, alpha, beta, rc, numeric, `latest`-named and invalid
  versions is tested; the workflow text is checked to use the plan.
- The workflow cannot publish a prerelease without a tag.

## Non-goals

Publishing anything (that is #551), changing the sanity, release or security
gates, or the npm OIDC setup.

## Retro

The workflow itself can only be exercised by a real tag push; the tag-selection
logic and the workflow wiring are tested, and #551 is the first real run.
