import { describe, expect, it } from "vitest";
import { runBounded } from "../../support/echo-host/bounded.js";

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe("runBounded deadline", () => {
  it("kills a command that sleeps past the deadline and returns promptly", async () => {
    const started = Date.now();
    const run = await runBounded("sleep", ["30"], 300);
    expect(run.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("kills descendants of the command, not only the command", async () => {
    const run = await runBounded("sh", ["-c", "sleep 30 & echo $!; wait"], 500);
    expect(run.timedOut).toBe(true);
    const grandchild = Number(run.stdout.trim());
    expect(grandchild).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(alive(grandchild)).toBe(false);
  });

  it("reports a command that finishes in time normally", async () => {
    const run = await runBounded("sh", ["-c", "echo ok"], 5_000);
    expect(run).toMatchObject({ status: 0, timedOut: false, stdout: "ok\n" });
  });
});
