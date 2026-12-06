import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BASE_BINDING, drain, encodeLine, hello, status, submit, untilFinal, type Frame, type OccurrenceBinding } from "../../support/echo-host/frames.js";
import { buildHost, nativeHost } from "../../support/echo-host/process-host.js";
import type { HostTransport } from "../../support/echo-host/transport.js";

// B1' T6: the occurrence is recorded in the namespace WAL with the operation.
// These cases need a real WAL, so they run only against the native host.
const BUILD_TIMEOUT_MS = 600_000;
const cargoMissing = spawnSync("cargo", ["--version"], { encoding: "utf8" }).status !== 0;
const requireNative = process.env["GRAFT_REQUIRE_NATIVE_HOST"] === "1";

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function walContains(dir: string, needle: string): boolean {
  const bytes = Buffer.from(needle, "utf8");
  return filesUnder(dir).some((file) => fs.readFileSync(file).includes(bytes));
}

function defineSuite(): void {
  let binary = "";
  const open: HostTransport[] = [];
  const dirs: string[] = [];
  beforeAll(() => {
    binary = buildHost(true);
  }, BUILD_TIMEOUT_MS);
  afterEach(async () => {
    await Promise.all(open.splice(0).map((t) => t.close()));
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const walDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-t6-wal-"));
    dirs.push(dir);
    return dir;
  };
  const start = async (options: Parameters<ReturnType<typeof nativeHost>["create"]>[0]): Promise<HostTransport> => {
    const t = await nativeHost(binary).create(options);
    open.push(t);
    return t;
  };
  const marker = (n: number): OccurrenceBinding => ({ ...BASE_BINDING, id: `occ-t6-marker-${String(n)}-zq` });

  describe("native host: durable occurrence", () => {
    it("holds the binding in the WAL once the occurrence is admitted, before it settles", async () => {
      const dir = walDir();
      const t = await start({ indexer: true, walDir: dir, faults: { held: ["slow"] } });
      const binding = { ...marker(1), operation: "slow" };
      t.write(encodeLine(submit(1, binding)));
      const frames = await drain(t, 1000);
      expect(frames.map((f) => f["stage"])).toEqual(["received", "admitted"]);
      expect(walContains(dir, binding.id)).toBe(true);
      expect(walContains(dir, binding.inputDigest)).toBe(true);
    });

    it("never reports a commit when the tick cannot write the occurrence node", async () => {
      const t = await start({ indexer: true, walDir: walDir(), faults: { occurrenceWrite: true } });
      const binding = marker(3);
      t.write(encodeLine(submit(1, binding)));
      expect((await untilFinal(t, 2000)).at(-1)).toMatchObject({ stage: "indeterminate", final: true });
      t.write(encodeLine(status(2, binding.id)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "indeterminate" });
      expect(t.effectCount()).toBe(0);
    });

    it("keeps WAL growth per single-tick occurrence under the 8 KiB ceiling in the packet budget (measured about 5.9 KB)", async () => {
      const dir = walDir();
      const t = await start({ indexer: true, walDir: dir });
      const total = 100;
      const bytes = (): number => filesUnder(dir).reduce((sum, file) => sum + fs.statSync(file).size, 0);
      t.write(encodeLine(submit(1, marker(100))));
      expect((await untilFinal(t, 2000)).at(-1)).toMatchObject({ stage: "committed" });
      const baseline = bytes();
      for (let n = 1; n <= total; n += 1) {
        t.write(encodeLine(submit(n + 1, marker(100 + n))));
        expect((await untilFinal(t, 5000)).at(-1)).toMatchObject({ stage: "committed" });
      }
      expect(t.effectCount()).toBe(total + 1);
      const perOccurrence = (bytes() - baseline) / total;
      expect(perOccurrence).toBeLessThan(8192);
    });

    it("never reports an admitted occurrence as committed, and commits it once released", async () => {
      const dir = walDir();
      const t = await start({ indexer: true, walDir: dir, faults: { held: ["slow"] } });
      const binding = { ...marker(2), operation: "slow" };
      t.write(encodeLine(submit(1, binding)));
      await drain(t, 1000);
      t.write(encodeLine(status(2, binding.id)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "indeterminate" });
      expect(t.effectCount()).toBe(0);
      t.release();
      expect(await drain(t, 1000)).toMatchObject([{ requestId: 1, stage: "committed", final: true }]);
      t.write(encodeLine(status(3, binding.id)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed" });
      expect(t.effectCount()).toBe(1);
    });

    it("counts one committed effect per occurrence under pipelined, interleaved and repeated submissions", async () => {
      const dir = walDir();
      const t = await start({ indexer: true, walDir: dir });
      const lines: Uint8Array[] = [];
      let id = 0;
      for (let n = 0; n < 8; n += 1) {
        const binding = marker(10 + n);
        lines.push(encodeLine(submit((id += 1), binding)));
        lines.push(encodeLine(submit((id += 1), binding)));
        lines.push(encodeLine(submit((id += 1), { ...binding, inputDigest: "e".repeat(64) })));
      }
      for (const line of lines) t.write(line);
      const outcomes = new Map<number, Frame>();
      for (const _line of lines) {
        const frames = await untilFinal(t, 2000);
        const last = frames.at(-1) ?? {};
        outcomes.set(Number(last["requestId"]), last);
      }
      for (let n = 0; n < 8; n += 1) {
        expect(outcomes.get(n * 3 + 1)).toMatchObject({ stage: "committed" });
        expect(outcomes.get(n * 3 + 2)).toMatchObject({ stage: "committed" });
        expect(outcomes.get(n * 3 + 3)).toMatchObject({ stage: "refused", code: "occurrence-conflict" });
      }
      expect(t.effectCount()).toBe(8);
    });

    it("keeps the record in the WAL across a host restart and serves a new occurrence afterwards", async () => {
      const dir = walDir();
      const first = await start({ indexer: true, walDir: dir });
      first.write(encodeLine(submit(1, marker(30))));
      expect((await untilFinal(first, 2000)).at(-1)).toMatchObject({ stage: "committed" });
      await first.close();
      expect(walContains(dir, marker(30).id)).toBe(true);
      const second = await start({ indexer: true, walDir: dir });
      second.write(encodeLine(hello(1)));
      expect((await untilFinal(second, 2000)).at(-1)).toMatchObject({ stage: "settled" });
      second.write(encodeLine(submit(2, marker(31))));
      expect((await untilFinal(second, 2000)).at(-1)).toMatchObject({ stage: "committed" });
      expect(walContains(dir, marker(30).id)).toBe(true);
      expect(walContains(dir, marker(31).id)).toBe(true);
    });

    it("refuses a conflicting binding without writing it to the WAL", async () => {
      const dir = walDir();
      const t = await start({ indexer: true, walDir: dir });
      t.write(encodeLine(submit(1, marker(40))));
      await untilFinal(t, 2000);
      t.write(encodeLine(submit(2, { ...marker(40), repository: "repo-conflict-zq" })));
      expect((await untilFinal(t, 2000)).at(-1)).toMatchObject({ stage: "refused", code: "occurrence-conflict" });
      expect(walContains(dir, "repo-conflict-zq")).toBe(false);
    });
  });
}

if (cargoMissing && requireNative) {
  describe("native host occurrence", () => {
    it("cargo is available (GRAFT_REQUIRE_NATIVE_HOST=1)", () => {
      throw new Error("GRAFT_REQUIRE_NATIVE_HOST=1 but `cargo` is not on PATH");
    });
  });
} else if (cargoMissing) {
  describe.skip("native host occurrence (skipped: cargo not on PATH)", () => {
    it("is skipped", () => undefined);
  });
} else {
  defineSuite();
}
