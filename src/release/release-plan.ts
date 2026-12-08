/**
 * Release plan for a package version: the npm dist-tag to publish under and
 * whether the GitHub release is a prerelease. A prerelease version must never
 * take `latest`.
 */

export type ReleasePlan =
  | {
    readonly ok: true;
    readonly version: string;
    readonly distTag: string;
    readonly prerelease: boolean;
  }
  | { readonly ok: false; readonly version: string; readonly reason: string };

// The semver.org reference expression.
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const FALLBACK_PRERELEASE_TAG = "next";

// An allowlist, because npm refuses a dist-tag that is a valid semver range
// (`x`, `v1`, `vx`, `vv1`, ...) and that would only fail at the last job, after
// the GitHub release exists. Any other first identifier falls back to `next`.
const PRERELEASE_TAGS: ReadonlySet<string> = new Set([
  "alpha",
  "beta",
  "rc",
  "canary",
  "dev",
  "next",
  "nightly",
  "preview",
  "snapshot",
]);

function prereleaseTag(prerelease: string): string {
  const first = (prerelease.split(".")[0] ?? "").toLowerCase();
  return PRERELEASE_TAGS.has(first) ? first : FALLBACK_PRERELEASE_TAG;
}

export function planRelease(version: string): ReleasePlan {
  const match = SEMVER.exec(version);
  if (match === null) {
    return { ok: false, version, reason: "not a valid semantic version (expected X.Y.Z or X.Y.Z-prerelease, no leading v)" };
  }
  const prerelease = match[4];
  if (prerelease === undefined) {
    return { ok: true, version, distTag: "latest", prerelease: false };
  }
  return { ok: true, version, distTag: prereleaseTag(prerelease), prerelease: true };
}
