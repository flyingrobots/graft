# v0.15.0-alpha.0 Release Verification Witness

## Discovery Facts

- Repository type: JS/TS package (pnpm); lockfile `pnpm-lock.yaml`
- Publishable unit: `@flyingrobots/graft` (npm)
- Version-bearing manifest: `package.json` (`0.14.0` -> `0.15.0-alpha.0`)
- Previous tag: `v0.14.0`
- Target tag: `v0.15.0-alpha.0`, published on the npm dist-tag `alpha`
- Release branch: `release/v0.15.0-alpha.0`
- Release baseline: `origin/main` at `9988ce9b` (includes the advisory overrides of #556 and the Node 20 grammar-load fix of #561, closing #559)
- Registry state before publication: `latest` is `0.14.0`; no `alpha` tag exists
- No local or remote `v0.15.0*` tag existed before preparation.

## Validation

Run on the release branch after merging `origin/main` at `9988ce9b`, with Node 22.23.1 and pnpm 10.30.0.

| Step | Command | Result |
| :--- | :--- | :--- |
| Lockfile | `pnpm install --frozen-lockfile` | pass |
| Worktree guard | `pnpm guard:agent-worktrees` | pass |
| Structural history | `pnpm schema:structural-history:check` | not run locally: the Wesley CLI is not installed on this machine; the release workflow's sanity job runs it |
| Lint | `pnpm lint` | pass |
| Typecheck | `pnpm typecheck` | pass |
| Surface gate | `pnpm release:surface-gate` | pass |
| Security | `pnpm security:check` | pass: critical=0 high=0 moderate=14 low=3 |
| Package | `pnpm pack:check` | pass: `flyingrobots-graft-0.15.0-alpha.0.tgz` |
| Registry | `npm view @flyingrobots/graft dist-tags --json` | `latest` is `0.14.0` |
| Full suite | `pnpm test` | not run locally; the pull request's CI and the release workflow's sanity job run it |

## Packed-tarball check on Node 20.11.1

`pnpm pack` produced the tarball, which `scripts/check-packed-parser.ts` (added by #561) installed with npm into a clean project, then started the parser from each entry in its own process.

| Node | Entry | Check | Result |
| :--- | :--- | :--- | :--- |
| 20.11.1 | `@flyingrobots/graft` (root) | `ensureParserReady()` with the bundled grammars | pass |
| 20.11.1 | `@flyingrobots/graft/browser` | `configureParserWasm` with injected bytes, then `ensureParserReady()` | pass |
| 22.23.1 | `@flyingrobots/graft` (root) | same | pass |
| 22.23.1 | `@flyingrobots/graft/browser` | same | pass |

Before #561 the root entry failed on 20.11.1 (`bad export type for tree_sitter_<lang>_external_scanner_create`) because grammars loaded concurrently; this is flyingrobots/graft#559, now fixed on `main`. The earlier failure is superseded, and the check no longer blocks the tag. Re-run results at this head: `pnpm pack:check` pass (`flyingrobots-graft-0.15.0-alpha.0.tgz`); `pnpm security:check` pass (critical=0 high=0 moderate=14 low=3).

## Dogfood

After the release PR merges and before tagging, run the merged `main` CLI version smoke. Not yet run.

## Merge, Tag, Publish

Pending: the release PR, then the tag `v0.15.0-alpha.0` on the merge commit, then the workflow run, GitHub Release URL and `npm view @flyingrobots/graft dist-tags --json` result, which are recorded on flyingrobots/graft#551.

## Non-Blocking Warnings

- npm reports `EBADENGINE` for a dependency that requires Node 22 when installing under 20.11.1.
- The local npm configuration warns that `NPM_TOKEN` is unset. Publication uses the repository's GitHub Actions OIDC trusted-publishing job.
