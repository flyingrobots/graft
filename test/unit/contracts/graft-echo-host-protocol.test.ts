import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const schemaPath = path.join(root, "schemas/graft-echo-host.v1.schema.json");
const vectorsPath = path.join(root, "schemas/graft-echo-host.v1.vectors.jsonl");

interface Vector {
  readonly name: string;
  readonly valid: boolean;
  readonly frame: unknown;
}

function loadVectors(): Vector[] {
  return fs
    .readFileSync(vectorsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Vector);
}

function validator() {
  const ajv = new Ajv2020({ strict: true, allErrors: false });
  ajv.addKeyword("x-limits");
  return ajv.compile(JSON.parse(fs.readFileSync(schemaPath, "utf8")) as object);
}

describe("graft-echo-host/1 protocol schema", () => {
  const vectors = loadVectors();
  const validate = validator();

  it("validates every valid vector and rejects every invalid vector", () => {
    for (const vector of vectors) {
      expect(validate(vector.frame), vector.name).toBe(vector.valid);
    }
  });

  it("has unique vector names", () => {
    const names = vectors.map((v) => v.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("covers every frame kind, stage and refusal code with a valid vector", () => {
    const frames = vectors.filter((v) => v.valid).map((v) => v.frame as Record<string, unknown>);
    const kinds = new Set(frames.map((f) => f["kind"]).filter(Boolean));
    expect([...kinds].sort()).toEqual(["hello", "status", "submit"]);
    const stages = new Set(frames.map((f) => f["stage"]).filter(Boolean));
    expect([...stages].sort()).toEqual(
      ["admitted", "committed", "deferred", "indeterminate", "published", "received", "refused", "settled"],
    );
    const codes = new Set(frames.map((f) => f["code"]).filter(Boolean));
    expect([...codes].sort()).toEqual([
      "duplicate-request", "exhausted", "frame-too-large", "malformed", "occurrence-conflict",
      "protocol-mismatch", "rejected", "unauthorized", "unknown-kind", "unsupported",
    ]);
  });

  it("rejects an unknown envelope field, unknown kind and unknown refusal code", () => {
    const base = { protocol: "graft-echo-host/1", requestId: 1, kind: "hello", body: { client: "graft" } };
    expect(validate(base)).toBe(true);
    expect(validate({ ...base, extra: 1 })).toBe(false);
    expect(validate({ ...base, kind: "frobnicate" })).toBe(false);
    expect(
      validate({ protocol: "graft-echo-host/1", requestId: 1, stage: "refused", final: true, code: "nope", body: {} }),
    ).toBe(false);
  });

  it("declares the four hello limits with recorded bounds", () => {
    const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
      $defs: { limits: { required: string[] } };
    };
    expect([...schema.$defs.limits.required].sort()).toEqual([
      "maxFrameBytes", "maxQueuedResponses", "maxRequestsInFlight", "maxResponseBytes",
    ]);
  });
});
