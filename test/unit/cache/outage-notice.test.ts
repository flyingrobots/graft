import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOutageNoticeThrottle, OutageNoticeSchema } from "../../../src/cache/outage-notice.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";
import { resolveOutage, type OutageDecision, type OutageKind, type OutageMode } from "../../../src/policy/outage.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-outage-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const open = (kind: OutageKind = "daemon-unavailable", mode: OutageMode = "advisory"): OutageDecision =>
  resolveOutage({ mode, kind });
const closed = (kind: OutageKind = "daemon-unavailable"): OutageDecision =>
  resolveOutage({ mode: "hook-lockdown", kind, config: { "hook-lockdown": "fail-closed" } });
const throttle = (extra: Partial<Parameters<typeof createOutageNoticeThrottle>[0]> = {}) =>
  createOutageNoticeThrottle({ root, ...extra });

describe("outage notice throttle", () => {
  it("warns on the first fail-open outage and suppresses the repeat", async () => {
    const t = throttle();
    const first = await t.noticeOutage({ decision: open(), sessionId: "s1" });
    const second = await t.noticeOutage({ decision: open(), sessionId: "s1" });
    expect(first).toMatchObject({ action: "allow", notify: true, throttle: "FIRST_FOR_KIND" });
    expect(second).toMatchObject({ action: "allow", notify: false, throttle: "ALREADY_NOTICED" });
  });

  it("warns independently per kind and per session", async () => {
    const t = throttle();
    await t.noticeOutage({ decision: open(), sessionId: "s1" });
    const kind = await t.noticeOutage({ decision: open("protocol-incompatible"), sessionId: "s1" });
    const session = await t.noticeOutage({ decision: open(), sessionId: "s2" });
    expect(kind.notify).toBe(true);
    expect(session.notify).toBe(true);
  });

  it("remembers across a restart", async () => {
    await throttle().noticeOutage({ decision: open(), sessionId: "s1" });
    const again = await throttle().noticeOutage({ decision: open(), sessionId: "s1" });
    expect(again).toMatchObject({ notify: false, throttle: "ALREADY_NOTICED" });
  });

  it("always notifies a fail-closed block and never touches state", async () => {
    const calls: string[] = [];
    const inner = createRecordStore({ root });
    const store = new Proxy(inner, { get(t, k, r) { calls.push(String(k)); return Reflect.get(t, k, r); } }) as RecordStore;
    const t = throttle({ store });
    const a = await t.noticeOutage({ decision: closed(), sessionId: "s1" });
    const b = await t.noticeOutage({ decision: closed(), sessionId: "s1" });
    for (const r of [a, b]) expect(r).toMatchObject({ action: "block", notify: true, throttle: "BLOCKING", osEnforced: false });
    expect(calls).toEqual([]);
  });

  it("keeps a block when the store fails", async () => {
    const broken = { read: () => Promise.reject(new Error("io")), write: () => Promise.reject(new Error("io")) } as unknown as RecordStore;
    const r = await throttle({ store: broken }).noticeOutage({ decision: closed(), sessionId: "s1" });
    expect(r).toMatchObject({ action: "block", throttle: "BLOCKING" });
  });

  it("suppresses the warning but keeps allowing when the store fails", async () => {
    const broken = { read: () => Promise.reject(new Error("io")), write: () => Promise.reject(new Error("io")) } as unknown as RecordStore;
    const r = await throttle({ store: broken }).noticeOutage({ decision: open(), sessionId: "s1" });
    expect(r).toMatchObject({ action: "allow", notify: false, throttle: "STATE_UNAVAILABLE" });
  });

  it("gives exactly one warning to concurrent identical outages", async () => {
    // Deterministic seam: both callers finish their first read before either writes.
    const inner = createRecordStore({ root });
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const store = {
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
    const t = createOutageNoticeThrottle({ root, store });
    const results = await Promise.all([
      t.noticeOutage({ decision: open(), sessionId: "s1" }),
      t.noticeOutage({ decision: open(), sessionId: "s1" }),
    ]);
    expect(results.filter((r) => r.notify)).toHaveLength(1);
    expect(results.filter((r) => r.throttle === "ALREADY_NOTICED")).toHaveLength(1);
  });

  it("suppresses the warning when the record is quarantined and does not recreate it", async () => {
    await throttle().noticeOutage({ decision: open(), sessionId: "s1" });
    const dir = path.join(root, "outage");
    const [name] = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    fs.writeFileSync(path.join(dir, name!), "{not json");
    const r = await throttle().noticeOutage({ decision: open(), sessionId: "s1" });
    expect(r).toMatchObject({ action: "allow", notify: false, throttle: "STATE_QUARANTINED" });
    const again = await throttle().noticeOutage({ decision: open("classification-failed"), sessionId: "s1" });
    expect(again).toMatchObject({ notify: false, throttle: "STATE_QUARANTINED" });
    expect(fs.readdirSync(dir).includes(name!)).toBe(false);
  });

  it("quarantines a valid record stored under another session's key", async () => {
    await throttle().noticeOutage({ decision: open(), sessionId: "s1" });
    const dir = path.join(root, "outage");
    const [name] = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    // Written through the store, so the envelope is valid and only the key binding is wrong.
    await createRecordStore({ root }).write(`outage/${name!}`, { sessionId: "other", noticed: [] }, { expectedGeneration: 1 });
    const r = await throttle().noticeOutage({ decision: open(), sessionId: "s1" });
    expect(r).toMatchObject({ action: "allow", notify: false, throttle: "STATE_QUARANTINED" });
  });

  it("rejects bad session ids and malformed decisions without touching state", async () => {
    const t = throttle();
    for (const sessionId of ["", "\ud800", 5 as never]) {
      await expect(t.noticeOutage({ decision: open(), sessionId })).rejects.toThrow(TypeError);
    }
    await expect(t.noticeOutage({ decision: { ...open(), extra: 1 } as never, sessionId: "s1" })).rejects.toThrow();
    const inherited = Object.create(open()) as OutageDecision;
    await expect(t.noticeOutage({ decision: inherited, sessionId: "s1" })).rejects.toThrow();
    expect(fs.existsSync(path.join(root, "outage"))).toBe(false);
  });

  it("returns a fresh projection, not the input decision", async () => {
    const decision = open();
    const r = await throttle().noticeOutage({ decision, sessionId: "s1" });
    expect(r).not.toBe(decision);
    expect(Object.keys(r).sort()).toEqual(["action", "kind", "layer", "mode", "notify", "osEnforced", "throttle"]);
  });
});

describe("OutageNoticeSchema", () => {
  const good = { layer: "outage", mode: "advisory", kind: "daemon-unavailable", action: "allow", notify: true, throttle: "FIRST_FOR_KIND", osEnforced: false };

  it("accepts a valid notice", () => {
    expect(OutageNoticeSchema.safeParse(good).success).toBe(true);
  });

  it("rejects unknown, inherited and inconsistent shapes", () => {
    expect(OutageNoticeSchema.safeParse({ ...good, extra: 1 }).success).toBe(false);
    const inherited = Object.create({ throttle: "FIRST_FOR_KIND" }) as Record<string, unknown>;
    Object.assign(inherited, { ...good, throttle: undefined });
    delete inherited["throttle"];
    expect(OutageNoticeSchema.safeParse(inherited).success).toBe(false);
    expect(OutageNoticeSchema.safeParse({ ...good, notify: false }).success).toBe(false);
    expect(OutageNoticeSchema.safeParse({ ...good, action: "block" }).success).toBe(false);
    expect(OutageNoticeSchema.safeParse({ ...good, osEnforced: true }).success).toBe(false);
  });

  it("restricts blocking notices to strict and hook-lockdown and requires them to notify", () => {
    const block = { ...good, mode: "strict", action: "block", notify: true, throttle: "BLOCKING" };
    expect(OutageNoticeSchema.safeParse(block).success).toBe(true);
    expect(OutageNoticeSchema.safeParse({ ...block, mode: "hook-lockdown" }).success).toBe(true);
    for (const mode of ["off", "advisory", "balanced"]) {
      expect(OutageNoticeSchema.safeParse({ ...block, mode }).success).toBe(false);
    }
    expect(OutageNoticeSchema.safeParse({ ...block, notify: false }).success).toBe(false);
  });
});
