import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideRead, type ReadDecision, type ReadDecisionInput } from "../../../src/policy/decision.js";
import {
  createAdvisoryThrottle,
  ThrottledGuidanceSchema,
} from "../../../src/cache/advisory-throttle.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";

const CWD = "/work/repo";

function decide(over: Partial<ReadDecisionInput> = {}): ReadDecision {
  return decideRead({
    path: "/work/repo/src/a.ts",
    cwd: CWD,
    authorizedRoots: [CWD],
    lines: 10,
    bytes: 200,
    mode: "advisory",
    ...over,
  });
}

/** A big file projects to an outline, which is reminder-eligible. */
const outline = (over: Partial<ReadDecisionInput> = {}): ReadDecision => decide({ lines: 5000, bytes: 400_000, ...over });
/** A banned file is refused with a different reason code. */
const refused = (): ReadDecision => decide({ path: "/work/repo/pnpm-lock.yaml" });

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-advisory-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function throttle(extra: Partial<Parameters<typeof createAdvisoryThrottle>[0]> = {}) {
  return createAdvisoryThrottle({ root, ...extra });
}

describe("advisory throttle", () => {
  it("fixtures are reminder-eligible with distinct reasons", () => {
    expect(outline().guidance?.action).toBe("remind");
    expect(refused().guidance?.action).toBe("remind");
    expect(outline().governance?.reason).not.toBe(refused().governance?.reason);
  });

  it("reminds on the first eligible decision and suppresses the repeat", async () => {
    const t = throttle();
    const first = await t.throttleGuidance({ decision: outline(), sessionId: "s1" });
    const second = await t.throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect(first).toMatchObject({ action: "remind", throttle: "FIRST_FOR_REASON" });
    expect(second).toMatchObject({ action: "none", throttle: "ALREADY_REMINDED" });
  });

  it("reminds independently per reason and per session", async () => {
    const t = throttle();
    await t.throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect((await t.throttleGuidance({ decision: refused(), sessionId: "s1" })).action).toBe("remind");
    expect((await t.throttleGuidance({ decision: outline(), sessionId: "s2" })).action).toBe("remind");
  });

  it("stops reminding after the per-session cap", async () => {
    const t = throttle({ maxPerSession: 1 });
    expect((await t.throttleGuidance({ decision: outline(), sessionId: "s1" })).action).toBe("remind");
    const capped = await t.throttleGuidance({ decision: refused(), sessionId: "s1" });
    expect(capped).toMatchObject({ action: "none", throttle: "SESSION_CAP" });
  });

  it("remembers reminders across a restart", async () => {
    await throttle().throttleGuidance({ decision: outline(), sessionId: "s1" });
    const restarted = throttle();
    const again = await restarted.throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect(again).toMatchObject({ action: "none", throttle: "ALREADY_REMINDED" });
  });

  it("never touches state for ineligible decisions", async () => {
    const inner = createRecordStore({ root });
    const calls: string[] = [];
    const store = {
      ...inner,
      async read(...args: Parameters<RecordStore["read"]>) {
        calls.push("read");
        return inner.read(...args);
      },
      async write(...args: Parameters<RecordStore["write"]>) {
        calls.push("write");
        return inner.write(...args);
      },
    } as RecordStore;
    const t = createAdvisoryThrottle({ root, store });
    const off = await t.throttleGuidance({ decision: outline({ mode: "off" }), sessionId: "s1" });
    const small = await t.throttleGuidance({ decision: decide(), sessionId: "s1" });
    const denied = await t.throttleGuidance({ decision: decide({ path: "/elsewhere/a.ts" }), sessionId: "s1" });
    for (const r of [off, small, denied]) expect(r).toMatchObject({ action: "none", throttle: "NOT_ELIGIBLE" });
    expect(calls).toEqual([]);
  });

  it("refuses session ids that are not well-formed Unicode", async () => {
    const t = throttle();
    for (const sessionId of ["\ud800", "\ud801", "a\udc00b"]) {
      await expect(t.throttleGuidance({ decision: outline(), sessionId })).rejects.toThrow(TypeError);
    }
    expect(fs.existsSync(path.join(root, "advisory"))).toBe(false);
  });

  it("gives exactly one reminder to concurrent identical decisions", async () => {
    // Deterministic seam: both callers finish their first read before either writes.
    const inner = createRecordStore({ root });
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const store: RecordStore = {
      ...inner,
      async read(...args: Parameters<RecordStore["read"]>) {
        const result = await inner.read(...args);
        if (arrived < 2) {
          arrived += 1;
          if (arrived === 2) release();
          await gate;
        }
        return result;
      },
    } as RecordStore;
    const t = createAdvisoryThrottle({ root, store });
    const results = await Promise.all([
      t.throttleGuidance({ decision: outline(), sessionId: "s1" }),
      t.throttleGuidance({ decision: outline(), sessionId: "s1" }),
    ]);
    expect(results.filter((r) => r.action === "remind")).toHaveLength(1);
    expect(results.filter((r) => r.throttle === "ALREADY_REMINDED")).toHaveLength(1);
  });

  it("fails closed when the state record is quarantined and does not recreate it", async () => {
    const t = throttle();
    await t.throttleGuidance({ decision: outline(), sessionId: "s1" });
    const dir = path.join(root, "advisory");
    const [name] = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    fs.writeFileSync(path.join(dir, name!), "{not json");
    const r = await throttle().throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect(r).toMatchObject({ action: "none", throttle: "STATE_QUARANTINED" });
    // Record is gone (moved aside): still quarantined, not silently reset.
    const again = await throttle().throttleGuidance({ decision: refused(), sessionId: "s1" });
    expect(again).toMatchObject({ action: "none", throttle: "STATE_QUARANTINED" });
    expect(fs.readdirSync(dir).some((n) => n === name)).toBe(false);
  });

  it("quarantines a record whose sessionId does not match its key", async () => {
    const t = throttle();
    await t.throttleGuidance({ decision: outline(), sessionId: "s1" });
    const dir = path.join(root, "advisory");
    const [name] = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    const file = path.join(dir, name!);
    const env = JSON.parse(fs.readFileSync(file, "utf8")) as { data: { sessionId: string } };
    env.data.sessionId = "someone-else";
    fs.writeFileSync(file, JSON.stringify(env));
    const r = await throttle().throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect(r).toMatchObject({ action: "none", throttle: "STATE_QUARANTINED" });
  });

  it("quarantines a record with an unknown or inherited field", async () => {
    const t = throttle();
    await t.throttleGuidance({ decision: outline(), sessionId: "s1" });
    const dir = path.join(root, "advisory");
    const [name] = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    const file = path.join(dir, name!);
    const env = JSON.parse(fs.readFileSync(file, "utf8")) as { data: Record<string, unknown> };
    env.data["extra"] = true;
    fs.writeFileSync(file, JSON.stringify(env));
    const r = await throttle().throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect(r.throttle).toBe("STATE_QUARANTINED");
  });

  it("fails open without blocking when the store errors", async () => {
    const inner = createRecordStore({ root });
    const store = { ...inner, read: () => Promise.reject(new Error("disk")) } as unknown as RecordStore;
    const r = await createAdvisoryThrottle({ root, store }).throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect(r).toMatchObject({ action: "none", throttle: "STATE_UNAVAILABLE" });
  });

  it("rejects non-string session IDs and malformed decisions", async () => {
    const t = throttle();
    for (const bad of [1, null, undefined, {}, ["s"], ""]) {
      await expect(t.throttleGuidance({ decision: outline(), sessionId: bad as unknown as string })).rejects.toThrow();
    }
    const withExtra = { ...outline(), extra: 1 } as unknown as ReadDecision;
    await expect(t.throttleGuidance({ decision: withExtra, sessionId: "s1" })).rejects.toThrow();
  });
});

describe("ThrottledGuidanceSchema", () => {
  const good = { layer: "guidance", mode: "advisory", action: "remind", throttle: "FIRST_FOR_REASON" };

  it("accepts a valid shape", () => {
    expect(ThrottledGuidanceSchema.safeParse(good).success).toBe(true);
  });

  it("rejects unknown fields, inherited fields and an unthrottled block", () => {
    expect(ThrottledGuidanceSchema.safeParse({ ...good, extra: 1 }).success).toBe(false);
    expect(ThrottledGuidanceSchema.safeParse({ ...good, action: "block" }).success).toBe(false);
    const inherited = Object.create({ throttle: "FIRST_FOR_REASON" }) as Record<string, unknown>;
    Object.assign(inherited, { layer: "guidance", mode: "advisory", action: "remind" });
    expect(ThrottledGuidanceSchema.safeParse(inherited).success).toBe(false);
  });

  it("returned results are frozen and parse", async () => {
    const r = await throttle().throttleGuidance({ decision: outline(), sessionId: "s1" });
    expect(Object.isFrozen(r)).toBe(true);
    expect(ThrottledGuidanceSchema.safeParse(r).success).toBe(true);
  });

  it.each(["off", "advisory"] as const)("never blocks on a hand-built guidance block in %s mode", async (mode) => {
    const forged = JSON.parse(JSON.stringify(decideRead({
      path: "/work/repo/src/a.ts", cwd: CWD, authorizedRoots: [CWD], lines: 5000, bytes: 400_000, mode: "balanced",
    }))) as { guidance: { mode: string } };
    forged.guidance.mode = mode;
    const out = await throttle().throttleGuidance({ decision: forged as unknown as ReadDecision, sessionId: "s1" })
      .catch(() => null);
    expect(out?.action === "block" || out?.throttle === "BLOCKING").toBe(false);
  });
});
