import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RecordGenerationConflictError, createRecordStore } from "../../../src/mcp/record-store.js";

const any = (_v: unknown): _v is unknown => true;

describe("record store remove", () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-rm-")));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("removes a record at the expected generation and reads absent afterwards", async () => {
    const store = createRecordStore({ root });
    await store.write("a/x.json", { v: 1 }, { expectedGeneration: 0 });
    expect(await store.remove("a/x.json", { expectedGeneration: 1 })).toEqual({ status: "removed" });
    expect(await store.read("a/x.json", any)).toEqual({ status: "absent" });
    expect(await store.read("a/x.json", any, { failClosedOnQuarantine: true })).toEqual({ status: "absent" });
  });

  it("refuses a stale generation and keeps the record", async () => {
    const store = createRecordStore({ root });
    await store.write("a/x.json", { v: 1 }, { expectedGeneration: 0 });
    await store.write("a/x.json", { v: 2 }, { expectedGeneration: 1 });
    await expect(store.remove("a/x.json", { expectedGeneration: 1 })).rejects.toBeInstanceOf(RecordGenerationConflictError);
    expect(await store.read("a/x.json", any)).toMatchObject({ status: "ok", generation: 2 });
  });

  it("reports an absent record as absent and refuses a nonzero expectation", async () => {
    const store = createRecordStore({ root });
    expect(await store.remove("a/x.json", { expectedGeneration: 0 })).toEqual({ status: "absent" });
    await expect(store.remove("a/x.json", { expectedGeneration: 3 })).rejects.toBeInstanceOf(RecordGenerationConflictError);
  });

  it("refuses an unsafe path", async () => {
    await expect(createRecordStore({ root }).remove("../escape.json", { expectedGeneration: 0 })).rejects.toThrow(/unsafe/u);
  });

  it("exactly one of two racing removers removes the record", async () => {
    const store = createRecordStore({ root });
    await store.write("a/x.json", { v: 1 }, { expectedGeneration: 0 });
    const results = await Promise.allSettled([
      store.remove("a/x.json", { expectedGeneration: 1 }),
      createRecordStore({ root }).remove("a/x.json", { expectedGeneration: 1 }),
    ]);
    const removed = results.filter((r) => r.status === "fulfilled" && r.value.status === "removed");
    expect(removed).toHaveLength(1);
    expect(await store.read("a/x.json", any)).toEqual({ status: "absent" });
  });
});
