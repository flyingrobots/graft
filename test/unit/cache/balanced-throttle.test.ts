import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideRead, type ReadDecisionInput } from "../../../src/policy/decision.js";
import { createAdvisoryThrottle, ThrottledGuidanceSchema } from "../../../src/cache/advisory-throttle.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";

function decide(over: Partial<ReadDecisionInput> = {}) {
  return decideRead({
    path: "/work/repo/src/a.ts",
    cwd: "/work/repo",
    authorizedRoots: ["/work/repo"],
    lines: 5000,
    bytes: 400_000,
    mode: "balanced",
    ...over,
  });
}

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-balanced-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("balanced throttle", () => {
  it("blocks every repeat and never touches state", async () => {
    const calls: string[] = [];
    const inner = createRecordStore({ root });
    const store = {
      ...inner,
      async read(...a: Parameters<RecordStore["read"]>) {
        calls.push("read");
        return inner.read(...a);
      },
      async write(...a: Parameters<RecordStore["write"]>) {
        calls.push("write");
        return inner.write(...a);
      },
    } as RecordStore;
    const t = createAdvisoryThrottle({ root, store, maxPerSession: 0 });
    for (let i = 0; i < 3; i += 1) {
      const r = await t.throttleGuidance({ decision: decide(), sessionId: "s1" });
      expect(r).toMatchObject({ mode: "balanced", action: "block", throttle: "BLOCKING" });
      expect(ThrottledGuidanceSchema.safeParse(r).success).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("keeps blocking when the store errors or is quarantined", async () => {
    const inner = createRecordStore({ root });
    const store = { ...inner, read: () => Promise.reject(new Error("disk")) } as unknown as RecordStore;
    const r = await createAdvisoryThrottle({ root, store }).throttleGuidance({ decision: decide(), sessionId: "s1" });
    expect(r.action).toBe("block");
  });

  it("still throttles balanced reminders for refusals once per reason", async () => {
    const t = createAdvisoryThrottle({ root });
    const refusal = decide({ path: "/work/repo/pnpm-lock.yaml", lines: 1, bytes: 1 });
    const first = await t.throttleGuidance({ decision: refusal, sessionId: "s1" });
    const second = await t.throttleGuidance({ decision: refusal, sessionId: "s1" });
    expect(first).toMatchObject({ mode: "balanced", action: "remind", throttle: "FIRST_FOR_REASON" });
    expect(second).toMatchObject({ action: "none", throttle: "ALREADY_REMINDED" });
  });

  it("does not remind for a cheap balanced read", async () => {
    const r = await createAdvisoryThrottle({ root }).throttleGuidance({
      decision: decide({ lines: 1, bytes: 1 }),
      sessionId: "s1",
    });
    expect(r).toMatchObject({ action: "none", throttle: "NOT_ELIGIBLE" });
  });

  it("schema accepts block only with BLOCKING", () => {
    const base = { layer: "guidance", mode: "balanced" };
    expect(ThrottledGuidanceSchema.safeParse({ ...base, action: "block", throttle: "BLOCKING" }).success).toBe(true);
    expect(ThrottledGuidanceSchema.safeParse({ ...base, action: "block", throttle: "FIRST_FOR_REASON" }).success).toBe(false);
    expect(ThrottledGuidanceSchema.safeParse({ ...base, action: "remind", throttle: "BLOCKING" }).success).toBe(false);
  });
});

describe("strict throttle", () => {
  it("blocks every repeat without touching state, even with a failing store", async () => {
    const calls: string[] = [];
    const store = {
      ...createRecordStore({ root }),
      read: () => {
        calls.push("read");
        return Promise.reject(new Error("disk"));
      },
    } as unknown as RecordStore;
    const t = createAdvisoryThrottle({ root, store, maxPerSession: 0 });
    for (let i = 0; i < 3; i += 1) {
      const r = await t.throttleGuidance({ decision: decide({ mode: "strict", lines: 100, bytes: 4000 }), sessionId: "s1" });
      expect(r).toMatchObject({ mode: "strict", action: "block", throttle: "BLOCKING" });
    }
    expect(calls).toEqual([]);
  });

  it("never blocks off or advisory on the same read", async () => {
    const t = createAdvisoryThrottle({ root });
    for (const mode of ["off", "advisory"] as const) {
      const r = await t.throttleGuidance({ decision: decide({ mode, lines: 100, bytes: 4000 }), sessionId: "s1" });
      expect(r.action).not.toBe("block");
    }
  });
});
