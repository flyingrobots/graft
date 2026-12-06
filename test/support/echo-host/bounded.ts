import { spawn } from "node:child_process";

export interface BoundedResult { status: number | null; stdout: string; stderr: string; timedOut: boolean }

// Run a command in its own process group with an enforced deadline. On expiry
// the whole group (the command and its build descendants) gets SIGKILL, and
// the promise resolves with timedOut=true; it never blocks the event loop.
export function runBounded(command: string, args: readonly string[], timeoutMs: number): Promise<BoundedResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-(child.pid ?? 0), "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, timedOut }); });
  });
}

export function assertWithinDeadline(run: BoundedResult, what: string, timeoutMs: number): void {
  if (run.timedOut) throw new Error(`${what} exceeded its ${String(timeoutMs)} ms deadline and was killed`);
}
