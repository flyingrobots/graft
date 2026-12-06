# Opened-root pre-check uses the G2.3 path validator (#339)

## Hill

One lexical path validator guards both scope normalization (G2.3) and the
opened-root pre-check (G2.5), so the two cannot drift.

## Acceptance criteria

- `src/contracts/workspace-scope.ts` exports `checkRootRelativePath`, which
  returns a `ScopeRejection` or `null`.
- `OpenedRoot.readBytes` calls it and refuses with `PATH_OUTSIDE_ROOT` before
  the opener is called.
- Refused: drive-qualified (`C:secret`), control characters, non-NFC text,
  lone surrogates, paths over 4096 UTF-8 bytes, plus the existing cases
  (absolute, `.`/`..`, empty segments, backslash, NUL, empty).
- The pre-check comment says the validator is shared and still only a floor.

## Playback questions

- Does the opener ever see a path the scope normalizer would refuse? No.
- Is a file name containing glob characters (`*`, `[`) still readable? Yes:
  a path names one file, so glob syntax is not checked.

## Non-goals

The race-safe opener (#116, G2.6). Glob validation (G2.4).
