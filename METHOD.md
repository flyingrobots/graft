# METHOD

The Graft work doctrine: Issues, a loop, and honest bookkeeping.

## Principles

- **The agent and the human sit at the same table.** Both matter. Both are named in every design. Default to the agent surface first.
- **Issues are the coordination layer.** GitHub issues with `issue-dag/2` frontmatter are the only tracker; edges are decisions.
- **Tests encode contractual expectations.** Design names the problem; tests provide executable evidence within stated limits under [TESTING_STANDARDS.md](TESTING_STANDARDS.md).
- **Reproducibility is part of done.** Results must retain the inputs, environment, and oracle needed to rerun and assess the evidence.
- **Design packets come first.** Every implementation cycle starts by making
  the design packet explicit before RED/GREEN work begins.

## Structure

| Signpost | Role |
| :--- | :--- |
| **`README.md`** | Public front door and project identity. |
| **`GUIDE.md`** | Orientation and productive-fast path. |
| **`BEARING.md`** | Current direction and active tensions. |
| **`VISION.md`** | Core tenets and the provenance-aware mission. |
| **`ARCHITECTURE.md`** | Authoritative structural reference. |
| **`AGENTS.md`** | Context recovery protocol for AI and humans. |
| **`METHOD.md`** | Repo work doctrine (this document). |
| **`TESTING_STANDARDS.md`** | Binding testing policy; scope and actual enforcement in `docs/testing/adoption.md`. |

## Work Tracking (Taskalisk)

Work lives in GitHub issues, not backlog cards or lane directories.

- Every issue is opened from a canonical Taskalisk template and carries
  `issue-dag/2` frontmatter. Prerequisites are `.blocked_by` edges, edited with
  `taskalisk edit --add-edge`.
- The frontier comes from `taskalisk plan`. `taskalisk doctor` reports issues
  that lack frontmatter.
- Debt is a `task` issue (`bug` when the cause is unknown); ideas are `feature`
  issues. File them with `taskalisk create`.
- A design packet in `docs/design/` is still required before implementation.
- `docs/method/backlog/` is a frozen archive of pre-Taskalisk cards.

## The Cycle Loop

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Pull: taskalisk plan
    Pull --> Design: docs/design/
    Design --> Branch: cycle/
    Branch --> Red: failing tests
    Red --> Green: passing tests
    Green --> Retro: local findings/debt packet
    Retro --> Ship: PR to main
    Ship --> [*]
```

1. **Pull**: Select an issue from the `taskalisk plan` frontier.
2. **Design**: Create or update the `docs/design/` packet first. The packet
   must name the hill, acceptance criteria, playback questions, non-goals, and
   the expected test strategy before implementation begins.
3. **Branch**: Create `cycle/<cycle_name>`.
4. **Red**: Write failing tests based on the design's playback questions.
5. **Green**: Implement the solution until tests pass.
6. **Retro**: Complete the local retro before publishing. Capture findings,
   validation evidence, follow-on debt, and any required local retro artifacts;
   commit them with the cycle work.
7. **Ship**: Open a PR to `main` only after the local retro is complete,
   committed, and validated. Update `BEARING.md` and `CHANGELOG.md` after merge.

## Pull Request Opening Gate

A pull request is not the retro. Do not open a PR while the local cycle is still
waiting on retro work.

Before opening a PR:

1. Complete the local retro packet for the cycle.
2. Capture or reference the validation evidence that supports the retro.
3. File any follow-on debt or idea issues required by the retro with `taskalisk create`.
4. Commit the retro artifacts with the implementation branch.
5. Run the validation appropriate to the changed surface.

If the retro automation is unavailable, write the retro locally by hand and
commit it before opening the PR. The PR may review the retro, but it must not be
the first place the retro exists.

## Naming Convention
Cycle and design files follow: `<LEGEND>_<slug>.md`
Example: `WARP_strand-collapse-witness.md`
