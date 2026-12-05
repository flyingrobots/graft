/* eslint-disable @typescript-eslint/no-deprecated -- deliberately exercises or re-exports the deprecated Edict aliases (#280) */
import { describe, expect, expectTypeOf, it } from "vitest";
import * as api from "../../../src/index.js";
import type {
  AmbyteProjectionBundle,
  AmbyteProjectionProvider,
  EdictProjectionBundle,
  EdictProjectionProvider,
} from "../../../src/index.js";

const provider = (): AmbyteProjectionProvider => ({
  project(input): AmbyteProjectionBundle {
    return {
      language: "edict",
      name: input.name,
      basis: input.basis ?? null,
      syntax: { state: "available", value: { spans: [] } },
      diagnostics: { items: [] },
      core: { state: "not_requested" },
      targetIr: { state: "not_requested" },
      status: { status: "ok", checked: 1, errors: 0, exitCode: 0 },
    };
  },
});

describe("Ambyte projection names and deprecated Edict aliases", () => {
  it("export the Ambyte names as the canonical values", () => {
    expect(typeof api.createAmbyteCliProjectionProvider).toBe("function");
    expect(typeof api.AmbyteProjectionError).toBe("function");
    expect(new api.AmbyteProjectionError("x").name).toBe("AmbyteProjectionError");
  });

  it("keep every Edict value export as the identical Ambyte function or class", () => {
    expect(api.createEdictCliProjectionProvider).toBe(api.createAmbyteCliProjectionProvider);
    expect(api.EdictProjectionError).toBe(api.AmbyteProjectionError);
    expect(new api.EdictProjectionError("x")).toBeInstanceOf(api.AmbyteProjectionError);
  });

  it("keep Edict type names assignable in both directions", () => {
    expectTypeOf<EdictProjectionBundle>().toEqualTypeOf<AmbyteProjectionBundle>();
    expectTypeOf<EdictProjectionProvider>().toEqualTypeOf<AmbyteProjectionProvider>();
  });

  it("project through ambyteProjector and the deprecated edictProjector", () => {
    for (const option of ["ambyteProjector", "edictProjector"] as const) {
      const buffer = api.createStructuredBuffer("demo.edict", "package demo@1;\n", {
        [option]: provider(),
      });
      try {
        expect(buffer.format).toBe("edict");
        expect(buffer.ambyteProjection()?.name).toBe("demo.edict");
        expect(buffer.edictProjection()).toBe(buffer.ambyteProjection());
      } finally {
        buffer.dispose();
      }
    }
  });

  it("prefers ambyteProjector when both options are given", () => {
    const winner: AmbyteProjectionProvider = {
      project: (input) => ({ ...provider().project(input), name: "ambyte-won" }),
    };
    const loser: AmbyteProjectionProvider = {
      project: (input) => ({ ...provider().project(input), name: "edict-won" }),
    };
    const buffer = api.createStructuredBuffer("demo.edict", "x", {
      ambyteProjector: winner,
      edictProjector: loser,
    });
    try {
      expect(buffer.ambyteProjection()?.name).toBe("ambyte-won");
    } finally {
      buffer.dispose();
    }
  });
});
