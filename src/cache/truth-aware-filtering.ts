// Truth-aware filtering (G4.7).
//
// A filtered aggregate is never presented as globally complete. The caller
// names its claim: a whole-scope claim over hidden inputs is `insufficient`; a
// restricted-scope claim gets the filtered aggregate labelled `partial`. Only
// an unfiltered aggregate is `complete`. Results are fresh named projections.
// See docs/design/SURFACE_g4-7-truth-aware-filtering.md.

import type { ArtifactEnvelope, ExpectedArtifactContext } from "./artifact-envelope.js";
import type { AggregateCache, AggregateCheck, AggregateShape } from "./aggregate-provenance.js";
import { copyJson, type EpochPutResult } from "./capability-epoch.js";
import type { JsonData } from "./incarnation-cache.js";

export type ScopeClaim = "whole-scope" | "restricted-scope";

export type TruthAwareResult =
  | { readonly status: "complete"; readonly aggregate: AggregateShape }
  | { readonly status: "partial"; readonly aggregate: AggregateShape }
  | { readonly status: "insufficient"; readonly reason: "partial-scope" | "not-separable" }
  | { readonly status: "miss"; readonly reason: string }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface TruthAwareCache {
  put(context: ExpectedArtifactContext, envelope: ArtifactEnvelope, aggregate: AggregateShape): Promise<EpochPutResult>;
  /** Throws TypeError when `claim` is not exactly "whole-scope" or "restricted-scope", before the cache is read. */
  get(context: ExpectedArtifactContext, artifactId: string, check: AggregateCheck, claim: ScopeClaim): Promise<TruthAwareResult>;
}

function own(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) throw new TypeError("cache result must be an object");
  const d = Object.getOwnPropertyDescriptor(source, key);
  return d !== undefined && "value" in d ? (d.value as unknown) : undefined;
}

function ownString(source: unknown, key: string): string {
  const v = own(source, key);
  if (typeof v !== "string") throw new TypeError(`cache result ${key} must be a string`);
  return v;
}

function freshAggregate(source: unknown): AggregateShape {
  return copyJson(own(source, "aggregate") as JsonData) as unknown as AggregateShape;
}

export function createTruthAwareCache(options: { readonly cache: AggregateCache }): TruthAwareCache {
  const { cache } = options;
  return {
    put: (context, envelope, aggregate) => cache.put(context, envelope, aggregate),

    async get(context, artifactId, check, claim) {
      // Read once, before any await; the caller's value is not touched again.
      const raw: unknown = claim;
      if (raw !== "whole-scope" && raw !== "restricted-scope") throw new TypeError("claim must be whole-scope or restricted-scope");
      const wholeScope = raw === "whole-scope";
      const got: unknown = await cache.get(context, artifactId, check);
      const status = own(got, "status");
      if (status === "hit") {
        const filtered = own(got, "filtered");
        if (typeof filtered !== "boolean") throw new TypeError("cache result filtered must be a boolean");
        if (!filtered) return { status: "complete", aggregate: freshAggregate(got) };
        if (wholeScope) return { status: "insufficient", reason: "partial-scope" };
        return { status: "partial", aggregate: freshAggregate(got) };
      }
      if (status === "quarantined") {
        return { status: "quarantined", quarantinePath: ownString(got, "quarantinePath"), reason: ownString(got, "reason") };
      }
      if (status !== "miss") throw new TypeError("cache result status is unknown");
      const reason = ownString(got, "reason");
      if (reason === "not-separable") return { status: "insufficient", reason: "not-separable" };
      return { status: "miss", reason };
    },
  };
}
