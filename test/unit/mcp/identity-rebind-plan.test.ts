import { describe, expect, it } from "vitest";
import { isIdentityRebindPlan, planIdentityRebind } from "../../../src/mcp/identity-rebind-plan.js";

const ws = (n: string) => `ws_${n}`;

describe("identity rebind plan (no silent merge)", () => {
  it("plans a one-to-one move to an unoccupied new ID", () => {
    const plan = planIdentityRebind({
      existing: [ws("a"), ws("b")],
      derivations: [{ oldWorkspaceId: ws("a"), newWorkspaceId: ws("a2") }],
    });
    expect(plan).toEqual({ rebinds: [{ oldWorkspaceId: ws("a"), newWorkspaceId: ws("a2") }], held: [], unchanged: [] });
    expect(isIdentityRebindPlan(plan)).toBe(true);
  });

  it("reports workspaces whose ID does not change as unchanged", () => {
    const plan = planIdentityRebind({
      existing: [ws("a")],
      derivations: [{ oldWorkspaceId: ws("a"), newWorkspaceId: ws("a") }],
    });
    expect(plan).toEqual({ rebinds: [], held: [], unchanged: [ws("a")] });
  });

  it("holds every old workspace that collides on one new ID instead of merging them", () => {
    const plan = planIdentityRebind({
      existing: [ws("a"), ws("b")],
      derivations: [
        { oldWorkspaceId: ws("a"), newWorkspaceId: ws("n") },
        { oldWorkspaceId: ws("b"), newWorkspaceId: ws("n") },
      ],
    });
    expect(plan.rebinds).toEqual([]);
    expect(plan.held).toEqual([
      { newWorkspaceId: ws("n"), oldWorkspaceIds: [ws("a"), ws("b")], reason: "collision" },
    ]);
  });

  it("holds a move onto an ID that a different existing workspace already owns", () => {
    const plan = planIdentityRebind({
      existing: [ws("a"), ws("b")],
      derivations: [{ oldWorkspaceId: ws("a"), newWorkspaceId: ws("b") }],
    });
    expect(plan.rebinds).toEqual([]);
    expect(plan.held).toEqual([{ newWorkspaceId: ws("b"), oldWorkspaceIds: [ws("a")], reason: "occupied" }]);
  });

  it("is deterministic regardless of input order", () => {
    const d = [
      { oldWorkspaceId: ws("a"), newWorkspaceId: ws("x") },
      { oldWorkspaceId: ws("b"), newWorkspaceId: ws("y") },
    ];
    const one = planIdentityRebind({ existing: [ws("a"), ws("b")], derivations: d });
    const two = planIdentityRebind({ existing: [ws("b"), ws("a")], derivations: [...d].reverse() });
    expect(two).toEqual(one);
  });

  it("rejects non-string IDs, an unknown old ID and a duplicated old ID", () => {
    const bad = (derivations: unknown, existing: unknown = [ws("a")]) =>
      () => planIdentityRebind({ existing, derivations } as never);
    expect(bad([{ oldWorkspaceId: 1, newWorkspaceId: ws("x") }])).toThrow(TypeError);
    expect(bad([{ oldWorkspaceId: ws("a"), newWorkspaceId: 2 }])).toThrow(TypeError);
    expect(bad([], [1])).toThrow(TypeError);
    expect(bad([{ oldWorkspaceId: ws("zzz"), newWorkspaceId: ws("x") }])).toThrow(RangeError);
    expect(
      bad([
        { oldWorkspaceId: ws("a"), newWorkspaceId: ws("x") },
        { oldWorkspaceId: ws("a"), newWorkspaceId: ws("y") },
      ]),
    ).toThrow(RangeError);
    expect(bad([{ oldWorkspaceId: ws("a"), newWorkspaceId: ws("x"), extra: 1 }])).toThrow(TypeError);
  });

  it("the plan guard rejects an object whose required fields are inherited", () => {
    const proto = { rebinds: [], held: [], unchanged: [] };
    const inherited = Object.assign(Object.create(proto) as object, { x: 1, y: 2, z: 3 });
    expect(isIdentityRebindPlan(inherited)).toBe(false);
    expect(isIdentityRebindPlan({ rebinds: [], held: [], unchanged: [] })).toBe(true);
  });

  it("the plan guard rejects unknown fields and non-string IDs at every level", () => {
    const good = {
      rebinds: [{ oldWorkspaceId: ws("a"), newWorkspaceId: ws("x") }],
      held: [{ newWorkspaceId: ws("n"), oldWorkspaceIds: [ws("b")], reason: "collision" }],
      unchanged: [ws("c")],
    };
    expect(isIdentityRebindPlan(good)).toBe(true);
    expect(isIdentityRebindPlan({ ...good, extra: 1 })).toBe(false);
    expect(isIdentityRebindPlan({ ...good, unchanged: [3] })).toBe(false);
    expect(isIdentityRebindPlan({ ...good, rebinds: [{ oldWorkspaceId: ws("a"), newWorkspaceId: 9 }] })).toBe(false);
    expect(isIdentityRebindPlan({ ...good, rebinds: [{ oldWorkspaceId: ws("a"), newWorkspaceId: ws("x"), extra: 1 }] })).toBe(false);
    expect(isIdentityRebindPlan({ ...good, held: [{ ...good.held[0], reason: "merge" }] })).toBe(false);
    expect(isIdentityRebindPlan({ ...good, held: [{ ...good.held[0], oldWorkspaceIds: [1] }] })).toBe(false);
    expect(isIdentityRebindPlan(null)).toBe(false);
  });
});
