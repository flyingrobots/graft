// Aggregate provenance (G4.6).
//
// An aggregate artifact (workspace map, index) records its path-level inputs in
// the envelope. On read, each input is judged against the requester's current
// view: a denied path is filtered out only if the aggregate was recorded as
// path-partitioned; otherwise the aggregate is regenerated (a miss). A changed
// input never filters, it regenerates. Output is a fresh projection and omitted
// entries leave no trace. See docs/design/SURFACE_g4-6-aggregate-provenance.md.

import type { ArtifactEnvelope, ArtifactSnapshot, ExpectedArtifactContext } from "./artifact-envelope.js";
import { copyJson, type EpochCache, type EpochGetResult, type EpochPutResult } from "./capability-epoch.js";
import type { JsonData } from "./incarnation-cache.js";

export type AggregateShape =
  | { readonly shape: "partitioned"; readonly entries: readonly { readonly path: string; readonly fact: JsonData }[] }
  | { readonly shape: "opaque"; readonly value: JsonData };

export interface AggregateCheck {
  /** Whether the requester may currently see the path. */
  allows(path: string): boolean;
  /** The path's current snapshot, or undefined when it is gone or unreadable. Never called for a denied path. */
  currentSnapshot(path: string): ArtifactSnapshot | undefined;
}

export type AggregateGetResult =
  | { readonly status: "hit"; readonly filtered: boolean; readonly aggregate: AggregateShape }
  | { readonly status: "miss"; readonly reason: string }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface AggregateCache {
  /** Throws RangeError or TypeError on a malformed envelope or aggregate. Copies its inputs before the first await. */
  put(context: ExpectedArtifactContext, envelope: ArtifactEnvelope, aggregate: AggregateShape): Promise<EpochPutResult>;
  get(context: ExpectedArtifactContext, artifactId: string, check: AggregateCheck): Promise<AggregateGetResult>;
}

const KIND = "maps" as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasExactOwnKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

/** Validates a plain-data aggregate against the envelope's input paths; undefined when malformed. */
function parseAggregate(value: unknown, inputPaths: readonly string[]): AggregateShape | undefined {
  if (!isRecord(value)) return undefined;
  if (value["shape"] === "opaque") {
    if (!hasExactOwnKeys(value, ["shape", "value"])) return undefined;
    return { shape: "opaque", value: value["value"] as JsonData };
  }
  if (value["shape"] !== "partitioned" || !hasExactOwnKeys(value, ["shape", "entries"])) return undefined;
  const entries = value["entries"];
  if (!Array.isArray(entries) || entries.length !== inputPaths.length) return undefined;
  const out: { path: string; fact: JsonData }[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry: unknown = entries[i];
    if (!isRecord(entry) || !hasExactOwnKeys(entry, ["path", "fact"])) return undefined;
    const path = entry["path"];
    if (typeof path !== "string" || path !== inputPaths[i]) return undefined;
    out.push({ path, fact: entry["fact"] as JsonData });
  }
  return { shape: "partitioned", entries: out };
}

function ownFunction(source: unknown, key: string): (...args: never[]) => unknown {
  if (typeof source !== "object" || source === null) throw new TypeError("check must be an object");
  const d = Object.getOwnPropertyDescriptor(source, key);
  if (d === undefined || !("value" in d) || typeof d.value !== "function") throw new TypeError(`check.${key} must be an own function`);
  return d.value as (...args: never[]) => unknown;
}

function sameSnapshot(recorded: ArtifactSnapshot, current: unknown): boolean {
  if (current === undefined) return false;
  if (!isRecord(current)) throw new TypeError("snapshot must be an object");
  const f = (key: string): unknown => {
    const d = Object.getOwnPropertyDescriptor(current, key);
    if (d === undefined || !("value" in d)) throw new TypeError(`snapshot.${key} must be an own data field`);
    return d.value as unknown;
  };
  const fileIdentity = f("fileIdentity");
  const size = f("size");
  const mtimeNs = f("mtimeNs");
  const sha256 = f("sha256");
  const stability = f("stability");
  if (typeof fileIdentity !== "string" || typeof size !== "number" || typeof mtimeNs !== "string"
    || (sha256 !== null && typeof sha256 !== "string") || typeof stability !== "string") {
    throw new TypeError("snapshot fields have the wrong types");
  }
  return stability === "stable" && fileIdentity === recorded.fileIdentity && size === recorded.size
    && mtimeNs === recorded.mtimeNs && sha256 === recorded.sha256;
}

function projectNonHit(got: Exclude<EpochGetResult, { status: "hit" }>): AggregateGetResult {
  if (got.status === "quarantined") return { status: "quarantined", quarantinePath: got.quarantinePath, reason: got.reason };
  return { status: "miss", reason: got.reason };
}

export function createAggregateCache(options: { readonly cache: EpochCache }): AggregateCache {
  const { cache } = options;

  return {
    async put(context, envelope, aggregate) {
      // Everything caller-owned is copied here, synchronously; only copies go down.
      const env = copyJson(envelope) as unknown as ArtifactEnvelope;
      const inputPaths = Array.isArray(env.inputs) ? env.inputs.map((i) => (isRecord(i) ? i["workspaceRelativePath"] : undefined)) : [];
      if (!inputPaths.every((p): p is string => typeof p === "string")) throw new RangeError("Invalid aggregate envelope inputs");
      const parsed = parseAggregate(copyJson(aggregate), inputPaths);
      if (parsed === undefined) throw new RangeError("Aggregate does not match its envelope inputs");
      return cache.put(context, KIND, env, parsed as unknown as JsonData);
    },

    async get(context, artifactId, check) {
      const allows = ownFunction(check, "allows") as (path: string) => unknown;
      const currentSnapshot = ownFunction(check, "currentSnapshot") as (path: string) => unknown;
      const got = await cache.get(context, KIND, artifactId);
      if (got.status !== "hit") return projectNonHit(got);
      // Judged after the last await: nothing can interleave between judgement and return.
      const inputs = got.envelope.inputs;
      const parsed = parseAggregate(copyJson(got.payload), inputs.map((i) => i.workspaceRelativePath));
      if (parsed === undefined) return { status: "miss", reason: "malformed-payload" };
      const allowed: boolean[] = [];
      for (const input of inputs) {
        const ok = allows(input.workspaceRelativePath);
        if (typeof ok !== "boolean") throw new TypeError("check.allows must return a boolean");
        allowed.push(ok);
        if (ok && !sameSnapshot(input.snapshot, currentSnapshot(input.workspaceRelativePath))) {
          return { status: "miss", reason: "input-changed" };
        }
      }
      const denied = allowed.some((ok) => !ok);
      if (!denied) return { status: "hit", filtered: false, aggregate: parsed };
      if (parsed.shape === "opaque") return { status: "miss", reason: "not-separable" };
      return {
        status: "hit",
        filtered: true,
        aggregate: { shape: "partitioned", entries: parsed.entries.filter((_, i) => allowed[i] === true) },
      };
    },
  };
}
