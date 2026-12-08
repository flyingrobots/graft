import { planRelease } from "../src/release/release-plan.js";

// Usage: tsx scripts/release-plan.ts <version>
// Prints `key=value` lines that are safe to append to $GITHUB_OUTPUT.
const version = process.argv[2] ?? "";
const plan = planRelease(version);
if (!plan.ok) {
  console.error(`release-plan: ${plan.reason}: ${JSON.stringify(plan.version)}`);
  process.exit(1);
}
console.log(`version=${plan.version}`);
console.log(`dist_tag=${plan.distTag}`);
console.log(`prerelease=${String(plan.prerelease)}`);
