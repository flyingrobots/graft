# Contributing to Graft

Thank you for your interest in contributing.

Please read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before
participating in issues, reviews, or pull requests.

## Development process

Graft uses **The Method** — a cycle-based development process. See
[METHOD.md](METHOD.md) for the full description.

For the runtime systems map, read [ARCHITECTURE.md](ARCHITECTURE.md)
before diving into implementation files.

The short version:

1. Work is tracked in `docs/method/backlog/` as markdown files.
2. Pulled work becomes a numbered cycle in `docs/design/<NNNN-slug>/`.
3. Every cycle follows: Design → RED → GREEN → Playback → PR → Close.
4. Every cycle ends with a retrospective, successful or not.

## Public intake and backlog mirroring

GitHub Issues is the public collaboration layer for bugs, ideas, and
feature requests. Internal execution still happens in:

- `docs/method/backlog/` for lane-owned cards
- `docs/design/` for cycle design packets
- `CHANGELOG.md` and `docs/releases/` for release truth

For each Issue that requires work, add or update the corresponding backlog
and design documentation in the repository. This keeps execution truth in
the repo while keeping triage and participation visible to newcomers.

See [docs/github-issues-mirroring.md](docs/github-issues-mirroring.md) for the
labeling, mapping, and sync rules.

## Getting started

```bash
git clone https://github.com/flyingrobots/graft.git
cd graft
pnpm install
pnpm test
```

`pnpm test` is intentionally Docker-isolated. It builds the repository
into a copy-in test image with `.git` excluded from the Docker context,
then runs Vitest inside that container. No supported package script runs
the suite against the host checkout.

## Before submitting a PR

- All tests pass in the isolated container: `pnpm test`
- Lint is clean: `pnpm lint`
- TypeScript compiles: `pnpm tsc --noEmit`
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/).
- CHANGELOG.md is updated for user-visible changes.

## Git hooks

The repo uses plain shell scripts in `scripts/hooks/`:

- **pre-commit**: lint must pass.
- **pre-push**: tests must pass.

Configure them locally:

```bash
git config --local core.hooksPath scripts/hooks
```

## Release flow

Before tagging a release:

1. **Update VISION.md metrics**: `./scripts/update-vision-metrics.sh`
   (updates frontmatter: cycle count, test count, backlog count,
   version, commit hash).
2. **Review prose sections**: VISION.md roadmap, legends, and phase
   summaries may need manual updates if new features shipped.
3. **Review README.md and GUIDE.md**: ensure they reflect any new
   tools, hooks, or setup changes.
4. **Verify invariants**: check `docs/invariants/` — all listed
   invariants must hold at release time.

### Prereleases

A prerelease such as `0.15.0-alpha.0` follows the same flow (release prep to
`main`, then a tag on that commit, `v0.15.0-alpha.0`, which must match
`package.json`). The release workflow publishes it to the npm dist-tag named by
its first prerelease identifier (`alpha`, `beta`, `rc`, and a few other known
names; `next` otherwise) and marks the
GitHub release as a prerelease, so `latest` never moves. Check
`scripts/release-plan.ts <version>` locally to see the computed tag, and verify
with `npm view @flyingrobots/graft dist-tags --json` after publishing. Details:
[docs/method/release.md](docs/method/release.md).

## Code style

- ESLint with maximum strictness. Zero warnings, zero errors.
- Tests are the spec. Write failing tests first.

## License

By contributing, you agree that your contributions will be licensed
under the Apache 2.0 License.
