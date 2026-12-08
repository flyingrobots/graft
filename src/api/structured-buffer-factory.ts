import { StructuredBuffer } from "../operations/structured-buffer.js";
import type { BufferRange, WarmProjectionBasis, WarmProjectionBundleResult } from "../operations/structured-buffer.js";
import type { ProseProjectionProvider } from "../operations/colorful-prose-projection.js";
import type { AmbyteProjectionProvider } from "../operations/edict-projection.js";
import type { ProjectionProviderRegistry } from "../operations/projection-provider-registry.js";
import type { ProjectionProfileResolver } from "../operations/projection-profile-resolver.js";

// Browser-safe: shared by the Node entry point and `@flyingrobots/graft/browser`.

export interface CreateStructuredBufferOptions {
  readonly language?: string | undefined;
  readonly profile?: string | null | undefined;
  readonly basis?: WarmProjectionBasis | undefined;
  readonly proseProjector?: ProseProjectionProvider | undefined;
  readonly ambyteProjector?: AmbyteProjectionProvider | undefined;
  /** @deprecated Use `ambyteProjector`. */
  readonly edictProjector?: AmbyteProjectionProvider | undefined;
  readonly projectionRegistry?: ProjectionProviderRegistry | undefined;
  readonly projectionProfileResolver?: ProjectionProfileResolver | undefined;
}

export interface CreateProjectionBundleOptions extends CreateStructuredBufferOptions {
  readonly viewport?: BufferRange | undefined;
}

export function createStructuredBuffer(
  path: string,
  content: string,
  options: CreateStructuredBufferOptions = {},
): StructuredBuffer {
  return new StructuredBuffer({
    path,
    content,
    language: options.language,
    profile: options.profile,
    basis: options.basis,
    proseProjector: options.proseProjector,
    ambyteProjector: options.ambyteProjector,
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
    edictProjector: options.edictProjector,
    projectionRegistry: options.projectionRegistry,
    projectionProfileResolver: options.projectionProfileResolver,
  });
}

export function createProjectionBundle(
  path: string,
  content: string,
  options: CreateProjectionBundleOptions = {},
): WarmProjectionBundleResult {
  const buffer = new StructuredBuffer({
    path,
    content,
    language: options.language,
    profile: options.profile,
    basis: options.basis,
    proseProjector: options.proseProjector,
    ambyteProjector: options.ambyteProjector,
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
    edictProjector: options.edictProjector,
    projectionRegistry: options.projectionRegistry,
    projectionProfileResolver: options.projectionProfileResolver,
  });
  try {
    return buffer.projectionBundle({ viewport: options.viewport });
  } finally {
    buffer.dispose();
  }
}
