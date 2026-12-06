import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runBounded } from "../../support/echo-host/bounded.js";

// A killed orphan can stay a zombie (state Z) until its parent reaps it; on a
// Linux runner whose PID 1 does not reap, kill(pid, 0) keeps succeeding for it.
// A zombie is dead, so treat state Z as not alive.
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch { return true; }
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
