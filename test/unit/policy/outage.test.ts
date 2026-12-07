import { describe, expect, it } from "vitest";
import {
  CONFIGURABLE_OUTAGE_MODES,
  OUTAGE_KINDS,
  OutageDecisionSchema,
  resolveOutage,
  type OutageMode,
} from "../../../src/policy/outage.js";

const FAIL_OPEN_ALWAYS: OutageMode[] = ["off", "advisory", "balanced"];

describe("resolveOutage", () => {
  it("fails open for off, advisory and balanced for every kind", () => {
    for (const mode of FAIL_OPEN_ALWAYS) {
      for (const kind of OUTAGE_KINDS) {
        expect(resolveOutage({ mode, kind })).toMatchObject({ behavior: "fail-open", action: "allow" });
      }
    }
  });

  it("does not let config change off, advisory or balanced", () => {
    for (const mode of FAIL_OPEN_ALWAYS) {
      expect(() =>
        resolveOutage({ mode, kind: "daemon-unavailable", config: { [mode]: "fail-closed" } as never }),
      ).toThrow();
    }
  });

  it("defaults strict and hook-lockdown to fail-open and follows config", () => {
    for (const mode of CONFIGURABLE_OUTAGE_MODES) {
      expect(resolveOutage({ mode, kind: "daemon-unavailable" })).toMatchObject({ action: "allow" });
      expect(resolveOutage({ mode, kind: "daemon-unavailable", config: {} })).toMatchObject({ action: "allow" });
      expect(resolveOutage({ mode, kind: "daemon-unavailable", config: { [mode]: "fail-closed" } })).toMatchObject({
        behavior: "fail-closed",
        action: "block",
      });
      expect(resolveOutage({ mode, kind: "daemon-unavailable", config: { [mode]: "fail-open" } })).toMatchObject({
        action: "allow",
      });
    }
  });

  it("applies each mode's own config entry only", () => {
    const config = { strict: "fail-closed", "hook-lockdown": "fail-open" } as const;
    expect(resolveOutage({ mode: "strict", kind: "classification-failed", config }).action).toBe("block");
    expect(resolveOutage({ mode: "hook-lockdown", kind: "classification-failed", config }).action).toBe("allow");
  });

  it("never claims OS enforcement", () => {
    const d = resolveOutage({ mode: "hook-lockdown", kind: "daemon-unavailable", config: { "hook-lockdown": "fail-closed" } });
    expect(d.osEnforced).toBe(false);
  });

  it("rejects unknown, inherited, accessor and invalid config", () => {
    const run = (config: unknown) => () => resolveOutage({ mode: "strict", kind: "daemon-unavailable", config: config as never });
    expect(run({ extra: "fail-open" })).toThrow();
    expect(run({ strict: "closed" })).toThrow();
    expect(run(Object.create({ strict: "fail-closed" }))).toThrow();
    expect(run(Object.defineProperty({}, "strict", { enumerable: true, get: () => "fail-closed" }))).toThrow();
    expect(run([])).toThrow();
    expect(run("fail-closed")).toThrow();
  });

  it("rejects an unsupported mode or kind", () => {
    expect(() => resolveOutage({ mode: "bogus" as never, kind: "daemon-unavailable" })).toThrow();
    expect(() => resolveOutage({ mode: "strict", kind: "bogus" as never })).toThrow();
  });

  it("returns a fresh frozen projection", () => {
    const config = { strict: "fail-closed" } as const;
    const d = resolveOutage({ mode: "strict", kind: "daemon-unavailable", config });
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.keys(d).sort()).toEqual(["action", "behavior", "kind", "layer", "mode", "osEnforced"]);
  });
});

describe("OutageDecisionSchema", () => {
  const good = () => resolveOutage({ mode: "strict", kind: "daemon-unavailable", config: { strict: "fail-closed" } });

  it("accepts a resolved decision", () => {
    expect(OutageDecisionSchema.safeParse(good()).success).toBe(true);
  });

  it("rejects unknown fields, inherited fields and inconsistent shapes", () => {
    expect(OutageDecisionSchema.safeParse({ ...good(), extra: 1 }).success).toBe(false);
    const inherited = Object.create({ action: "block" }) as Record<string, unknown>;
    Object.assign(inherited, { ...good(), action: undefined });
    delete inherited["action"];
    expect(OutageDecisionSchema.safeParse(inherited).success).toBe(false);
    expect(OutageDecisionSchema.safeParse({ ...good(), action: "allow" }).success).toBe(false);
    expect(OutageDecisionSchema.safeParse({ ...good(), mode: "balanced" }).success).toBe(false);
    expect(OutageDecisionSchema.safeParse({ ...good(), osEnforced: true }).success).toBe(false);
  });
});

describe("resolveOutage config copy", () => {
  it("refuses an own __proto__ key from JSON.parse instead of dropping it", () => {
    const config = JSON.parse('{"__proto__":"fail-closed"}') as never;
    expect(() => resolveOutage({ mode: "strict", kind: "daemon-unavailable", config })).toThrow();
  });
});
