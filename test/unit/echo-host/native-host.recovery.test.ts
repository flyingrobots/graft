import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BASE_BINDING, encodeLine, status, submit, untilFinal, type OccurrenceBinding } from "../../support/echo-host/frames.js";
import { buildHost, ProcessHost } from "../../support/echo-host/process-host.js";
import type { HostOptions } from "../../support/echo-host/transport.js";

// B1' T7: a restarted host recovers each occurrence's outcome from the WAL or
// reports it indeterminate, and refuses a WAL it cannot read. Crashes come from
// the host's own deterministic crash seam, never from racing a signal.
const BUILD_TIMEOUT_MS = 600_000;
const cargoMissing = spawnSync("cargo", ["--version"], { encoding: "utf8" }).status !== 0;
const requireNative = process.env["GRAFT_REQUIRE_NATIVE_HOST"] === "1";
const CRASH_EXIT_REFUSED_RECOVERY = 4;
const CRASH_EXIT_REFUSED_PACKAGE = 3;

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function snapshot(dir: string): Map<string, string> {
  return new Map(filesUnder(dir).sort().map((file) => [path.relative(dir, file), fs.readFileSync(file).toString("base64")]));
}

type CrashPoint = NonNullable<NonNullable<HostOptions["faults"]>["crash"]>["point"];

function defineSuite(): void {
  let binary = "";
  const open: ProcessHost[] = [];
  const dirs: string[] = [];
  beforeAll(() => {
    binary = buildHost(true);
  }, BUILD_TIMEOUT_MS);
  afterEach(async () => {
    await Promise.all(open.splice(0).map((t) => t.close()));
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const walDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-t7-wal-"));
    dirs.push(dir);
    return dir;
  };
  const start = (options: HostOptions): ProcessHost => {
    const host = new ProcessHost(binary, options);
    open.push(host);
    return host;
  };
  const occurrence = (n: number, operation = "ingest"): OccurrenceBinding => ({ ...BASE_BINDING, id: `occ-t7-${String(n)}-zq`, operation });

  /** Submits through a host that crashes at `point` and returns once it is dead. */
  const crashAt = async (dir: string, point: CrashPoint, binding: OccurrenceBinding): Promise<void> => {
    const host = start({ indexer: true, walDir: dir, faults: { crash: { point, operation: binding.operation } } });
    host.write(encodeLine(submit(1, binding)));
    const ended = await host.whenExited();
    expect(ended.signal).toBe("SIGABRT");
  };

  const statusOf = async (host: ProcessHost, id: string): Promise<Record<string, unknown>> => {
    host.write(encodeLine(status(90, id)));
    return (await untilFinal(host, 5000)).at(-1) ?? {};
  };

  describe("native host: crash recovery", () => {
    it("reports an occurrence unknown after a kill before admission, and commits it once on resubmission", async () => {
      const dir = walDir();
      const binding = occurrence(1, "crash-a");
      await crashAt(dir, "before-admission", binding);
      const restarted = start({ indexer: true, walDir: dir });
      expect(await statusOf(restarted, binding.id)).toMatchObject({ stage: "settled", body: { known: false } });
      restarted.write(encodeLine(submit(2, binding)));
      expect((await untilFinal(restarted, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      expect(restarted.effectCount()).toBe(1);
    });

    it("settles an admitted occurrence once after a kill before the tick", async () => {
      const dir = walDir();
      const binding = occurrence(2, "crash-b");
      await crashAt(dir, "after-admission", binding);
      const restarted = start({ indexer: true, walDir: dir });
      expect(await statusOf(restarted, binding.id)).toMatchObject({ stage: "committed", occurrence: { id: binding.id } });
      expect(restarted.effectCount()).toBe(1);
      restarted.write(encodeLine(submit(2, binding)));
      expect((await untilFinal(restarted, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      expect(restarted.effectCount()).toBe(1);
    });

    it("returns committed after a kill between the commit and the response, with no second effect", async () => {
      const dir = walDir();
      const binding = occurrence(3, "crash-c");
      await crashAt(dir, "after-commit", binding);
      const restarted = start({ indexer: true, walDir: dir });
      expect(await statusOf(restarted, binding.id)).toMatchObject({ stage: "committed" });
      restarted.write(encodeLine(submit(2, binding)));
      expect((await untilFinal(restarted, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      expect(restarted.effectCount()).toBe(1);
    });

    it("keeps the binding across a crash: a changed binding is an occurrence-conflict after recovery", async () => {
      const dir = walDir();
      const binding = occurrence(4, "crash-d");
      await crashAt(dir, "after-admission", binding);
      const restarted = start({ indexer: true, walDir: dir });
      restarted.write(encodeLine(submit(2, { ...binding, repository: "repo-other-zq" })));
      expect((await untilFinal(restarted, 5000)).at(-1)).toMatchObject({ stage: "refused", code: "occurrence-conflict" });
      expect(restarted.effectCount()).toBe(1);
    });

    it("recovers a committed history of several occurrences and serves new ones", async () => {
      const dir = walDir();
      const first = start({ indexer: true, walDir: dir });
      for (let n = 1; n <= 3; n += 1) {
        first.write(encodeLine(submit(n, occurrence(10 + n))));
        expect((await untilFinal(first, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      }
      await first.kill();
      const second = start({ indexer: true, walDir: dir });
      for (let n = 1; n <= 3; n += 1) expect(await statusOf(second, occurrence(10 + n).id)).toMatchObject({ stage: "committed" });
      expect(second.effectCount()).toBe(3);
      second.write(encodeLine(submit(5, occurrence(20))));
      expect((await untilFinal(second, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      expect(second.effectCount()).toBe(4);
    });

    it("discards an acceptance record torn mid-append and serves the committed history before it", async () => {
      const dir = walDir();
      const first = start({ indexer: true, walDir: dir });
      first.write(encodeLine(submit(1, occurrence(60))));
      expect((await untilFinal(first, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      await first.kill();
      const segment = filesUnder(dir).find((file) => file.endsWith(".ecwal") && file.includes("segments")) ?? "";
      const committedSize = fs.statSync(segment).size;
      const torn = occurrence(61, "crash-torn");
      await crashAt(dir, "after-admission", torn);
      const admittedSize = fs.statSync(segment).size;
      expect(admittedSize).toBeGreaterThan(committedSize);
      fs.truncateSync(segment, committedSize + Math.floor((admittedSize - committedSize) / 2));
      const restarted = start({ indexer: true, walDir: dir });
      expect(await statusOf(restarted, occurrence(60).id)).toMatchObject({ stage: "committed" });
      expect(await statusOf(restarted, torn.id)).toMatchObject({ stage: "settled", body: { known: false } });
      expect(restarted.effectCount()).toBe(1);
      restarted.write(encodeLine(submit(3, torn)));
      expect((await untilFinal(restarted, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      expect(restarted.effectCount()).toBe(2);
    });

    it("holds one effect per distinct committed occurrence under repeated seeded crashes", async () => {
      const dir = walDir();
      const points: CrashPoint[] = ["before-admission", "after-admission", "after-commit"];
      let seed = 0x5eed1234;
      const next = (limit: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % limit;
      };
      const submitted = new Map<string, OccurrenceBinding>();
      for (let round = 0; round < 12; round += 1) {
        const binding = occurrence(100 + next(6), `fuzz-${String(round)}`);
        const known = submitted.get(binding.id);
        const point = points[next(points.length)] ?? "after-commit";
        if (known === undefined) {
          await crashAt(dir, point, binding);
          if (point !== "before-admission") submitted.set(binding.id, binding);
        } else {
          // A known occurrence never reaches the crash point: it answers from the index.
          const replay = start({ indexer: true, walDir: dir });
          replay.write(encodeLine(submit(1, known)));
          expect((await untilFinal(replay, 5000)).at(-1)).toMatchObject({ stage: "committed" });
          await replay.kill();
        }
        const probe = start({ indexer: true, walDir: dir });
        for (const [id] of submitted) expect(await statusOf(probe, id)).toMatchObject({ stage: "committed" });
        expect(probe.effectCount()).toBe(submitted.size);
        await probe.kill();
      }
    }, 120_000);
  });

  describe("native host: corruption", () => {
    const committedWal = async (): Promise<string> => {
      const dir = walDir();
      const host = start({ indexer: true, walDir: dir });
      host.write(encodeLine(submit(1, occurrence(50))));
      expect((await untilFinal(host, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      await host.kill();
      return dir;
    };
    const refused = (dir: string, extra: string[] = []): { status: number | null; stdout: string } => {
      const run = spawnSync(binary, ["--indexer", "--wal-dir", dir, ...extra], { input: "", encoding: "utf8", timeout: 60_000 });
      return { status: run.status, stdout: run.stdout };
    };

    it("refuses a WAL whose bytes were changed, serves nothing, and leaves the files untouched", async () => {
      const dir = await committedWal();
      const target = filesUnder(dir).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0] ?? "";
      const bytes = fs.readFileSync(target);
      for (let at = 0; at < bytes.length; at += 7) bytes[at] = (bytes[at] ?? 0) ^ 0xff;
      fs.writeFileSync(target, bytes);
      const before = snapshot(dir);
      const run = refused(dir);
      expect(run.status).toBe(CRASH_EXIT_REFUSED_RECOVERY);
      expect(run.stdout).toBe("");
      expect(snapshot(dir)).toEqual(before);
    });

    it("refuses a WAL that is not a directory of records, and creates no history in its place", async () => {
      const parent = walDir();
      const notADirectory = path.join(parent, "wal");
      fs.writeFileSync(notADirectory, "not a wal");
      const run = refused(notADirectory);
      expect(run.status).toBe(CRASH_EXIT_REFUSED_RECOVERY);
      expect(fs.readFileSync(notADirectory, "utf8")).toBe("not a wal");
    });

    it("refuses a corrupt package over an existing history without touching the WAL", async () => {
      const dir = await committedWal();
      const before = snapshot(dir);
      const run = refused(dir, ["--fault-corrupt-package"]);
      expect(run.status).toBe(CRASH_EXIT_REFUSED_PACKAGE);
      expect(snapshot(dir)).toEqual(before);
    });

    it("still recovers the history after a refused start", async () => {
      const dir = await committedWal();
      expect(refused(dir, ["--fault-corrupt-package"]).status).toBe(CRASH_EXIT_REFUSED_PACKAGE);
      const host = start({ indexer: true, walDir: dir });
      expect(await statusOf(host, occurrence(50).id)).toMatchObject({ stage: "committed" });
    });
  });
}

if (cargoMissing && requireNative) {
  describe("native host recovery", () => {
    it("cargo is available (GRAFT_REQUIRE_NATIVE_HOST=1)", () => {
      throw new Error("GRAFT_REQUIRE_NATIVE_HOST=1 but `cargo` is not on PATH");
    });
  });
} else if (cargoMissing) {
  describe.skip("native host recovery (skipped: cargo not on PATH)", () => {
    it("is skipped", () => undefined);
  });
} else {
  defineSuite();
}
