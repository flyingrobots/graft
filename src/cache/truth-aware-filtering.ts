// Truth-aware filtering (G4.7). RED stub: passes G4.6 results through.
import type { ExpectedArtifactContext, ArtifactEnvelope } from "./artifact-envelope.js";
import type { AggregateCache, AggregateCheck, AggregateShape } from "./aggregate-provenance.js";
import type { EpochPutResult } from "./capability-epoch.js";

export type ScopeClaim = "whole-scope" | "restricted-scope";

export type TruthAwareResult =
  | { readonly status: "complete"; readonly aggregate: AggregateShape }
  | { readonly status: "partial"; readonly aggregate: AggregateShape }
  | { readonly status: "insufficient"; readonly reason: "partial-scope" | "not-separable" }
  | { readonly status: "miss"; readonly reason: string }
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly reason: string };

export interface TruthAwareCache {
  put(context: ExpectedArtifactContext, envelope: ArtifactEnvelope, aggregate: AggregateShape): Promise<EpochPutResult>;
  get(context: ExpectedArtifactContext, artifactId: string, check: AggregateCheck, claim: ScopeClaim): Promise<TruthAwareResult>;
}

export function createTruthAwareCache(options: { readonly cache: AggregateCache }): TruthAwareCache {
  const { cache } = options;
  return {
    put: (c, e, a) => cache.put(c, e, a),
    async get(context, artifactId, check) {
      return (await cache.get(context, artifactId, check)) as unknown as TruthAwareResult;
    },
  };
}
