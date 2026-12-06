// Artifact envelope (G4.1). RED stub: replaced by the implementation.
import type { VisibilityContext } from "../daemon/workspace-views.js";

export interface ArtifactEnvelope { readonly artifactId: string }
export function buildArtifactEnvelope(_params: unknown): ArtifactEnvelope { throw new Error("not implemented"); }
export function parseArtifactEnvelope(_value: unknown): unknown { throw new Error("not implemented"); }
export function checkArtifactAttach(_envelope: unknown, _expected: unknown): unknown { throw new Error("not implemented"); }
export type { VisibilityContext };
