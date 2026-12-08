import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { planRelease } from "../../../src/release/release-plan.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("release plan: npm dist-tag and GitHub prerelease flag", () => {
  it("publishes a plain version to latest, not as a prerelease", () => {
    expect(planRelease("0.15.0")).toEqual({ ok: true, version: "0.15.0", distTag: "latest", prerelease: false });
  });

  it.each([
    ["0.15.0-alpha.0", "alpha"],
    ["0.15.0-alpha", "alpha"],
    ["1.0.0-beta.2", "beta"],
    ["1.0.0-rc.1", "rc"],
    ["1.0.0-RC.1", "rc"],
    ["1.0.0-alpha.1.2", "alpha"],
    ["1.0.0-canary.3", "canary"],
  ])("publishes %s under dist-tag %s and never latest", (version, tag) => {
    expect(planRelease(version)).toEqual({ ok: true, version, distTag: tag, prerelease: true });
  });

  it("falls back to `next` when the first prerelease identifier is numeric", () => {
    expect(planRelease("1.0.0-0")).toEqual({ ok: true, version: "1.0.0-0", distTag: "next", prerelease: true });
    expect(planRelease("1.0.0-20261208.1")).toMatchObject({ distTag: "next", prerelease: true });
  });

  it("never lets a prerelease take `latest`, even when named latest", () => {
    expect(planRelease("1.0.0-latest.1")).toEqual({ ok: true, version: "1.0.0-latest.1", distTag: "next", prerelease: true });
  });

  it.each(["1.0.0-x.1", "1.0.0-X.1", "1.0.0-v1", "1.0.0-v12.3", "1.0.0-vx.1", "1.0.0-vv1", "1.0.0-vvx", "1.0.0-custom.1"])(
    "falls back to `next` for an identifier outside the allowlist, including ones npm refuses as semver-range tags: %s",
    (version) => {
      expect(planRelease(version)).toMatchObject({ distTag: "next", prerelease: true });
    },
  );

  it("ignores build metadata", () => {
    expect(planRelease("1.2.3+build.5")).toMatchObject({ distTag: "latest", prerelease: false });
    expect(planRelease("1.2.3-alpha.1+build.5")).toMatchObject({ distTag: "alpha", prerelease: true });
  });

  it.each(["", "v1.2.3", "1.2", "1.2.3-", "1.2.3-alpha..1", "01.2.3", "1.2.3-alpha_1", "latest"])(
    "refuses the invalid version %j",
    (version) => {
      expect(planRelease(version)).toMatchObject({ ok: false });
    },
  );

  it("prints shell-safe key=value lines through the script, and exits non-zero on a bad version", () => {
    const run = (version: string): string => execFileSync(
      process.execPath,
      ["--import", "tsx", path.join(ROOT, "scripts/release-plan.ts"), version],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(run("0.15.0-alpha.0").trim().split("\n")).toEqual([
      "version=0.15.0-alpha.0",
      "dist_tag=alpha",
      "prerelease=true",
    ]);
    expect(run("0.15.0").trim().split("\n")).toEqual(["version=0.15.0", "dist_tag=latest", "prerelease=false"]);
    expect(() => execFileSync(
      process.execPath,
      ["--import", "tsx", path.join(ROOT, "scripts/release-plan.ts"), "nope"],
      { cwd: ROOT, encoding: "utf8", stdio: "pipe" },
    )).toThrow();
  });
});

describe("release workflow uses the plan", () => {
  it("passes the computed dist-tag to npm publish and --prerelease to gh release create", async () => {
    const { readFileSync } = await import("node:fs");
    const workflow = readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
    expect(workflow).toContain("scripts/release-plan.ts");
    expect(workflow).toMatch(/npm@latest publish --access public --provenance --tag "\$\{\{ steps\.plan\.outputs\.dist_tag \}\}"/);
    expect(workflow).toMatch(/PRERELEASE_FLAG="--prerelease"/);
    expect(workflow).toMatch(/--verify-tag \\\n\s+\$PRERELEASE_FLAG/);
    // Both the release job and the publish job compute their own plan.
    expect(workflow.match(/id: plan\n/g)).toHaveLength(2);
    const publishJob = workflow.slice(workflow.indexOf("  publish:"));
    expect(publishJob.indexOf("id: plan")).toBeGreaterThan(-1);
    expect(publishJob.indexOf("id: plan")).toBeLessThan(publishJob.indexOf("npm@latest publish"));
    expect(workflow).not.toMatch(/publish --access public --provenance\s*$/m);
  });
});
