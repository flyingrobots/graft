import { startDaemonServer } from "../mcp/daemon-server.js";
import { MCP_TOOL_NAMES } from "../contracts/capabilities.js";
import { createGraftServer } from "../mcp/server.js";
import { startStdioServer } from "../mcp/stdio-server.js";
import { ObservationCache } from "../operations/observation-cache.js";
import {
  RepoWorkspace,
  WorkspaceRootMismatchError,
} from "../operations/repo-workspace.js";
import { StructuredBuffer } from "../operations/structured-buffer.js";
import {
  COLORFUL_CLI_MINIMUM_VERSION,
  createColorfulCliProseProjector,
} from "../adapters/colorful-cli-prose-projector.js";
import {
  createAmbyteCliProjectionProvider,
  createEdictCliProjectionProvider,
} from "../adapters/edict-cli-projection-provider.js";
import { AmbyteProjectionError, EdictProjectionError } from "../operations/edict-projection.js";
import {
  ProjectionProviderRegistryError,
  createProjectionProviderRegistry,
} from "../operations/projection-provider-registry.js";
import {
  ProjectionProfileResolverError,
  createProjectionProfileResolver,
} from "../operations/projection-profile-resolver.js";
import { GRAFT_VERSION } from "../version.js";
export {
  GRAFT_MINIMUM_GIT_VERSION,
  ensureGitVersionSupportsGraft,
} from "../git/version-guard.js";
export { ensureParserReady, isParserReady } from "../parser/runtime.js";
export {
  createProjectionBundle,
  createStructuredBuffer,
  type CreateProjectionBundleOptions,
  type CreateStructuredBufferOptions,
} from "./structured-buffer-factory.js";
export { createRepoLocalGraft, type CreateRepoLocalGraftOptions } from "./repo-local-graft.js";
export { createRepoWorkspace, type CreateRepoWorkspaceOptions } from "./repo-workspace.js";
export { callGraftTool, parseGraftToolPayload } from "./tool-bridge.js";
export { inspectLocalDaemon as inspectDaemon, type InspectDaemonOptions } from "../adapters/local-daemon-inspection-client.js";
export { inspectionObservationSchema, inspectionRequestSchema, inspectionResultSchema,
  type InspectionRequest, type InspectionObservation, type InspectionResult } from "../contracts/daemon-inspection.js";
export type { GitVersion, GitVersionGuardOptions } from "../git/version-guard.js";

export {
  COLORFUL_CLI_MINIMUM_VERSION,
  GRAFT_VERSION,
  MCP_TOOL_NAMES,
  ObservationCache,
  RepoWorkspace,
  WorkspaceRootMismatchError,
  StructuredBuffer,
  createColorfulCliProseProjector,
  createAmbyteCliProjectionProvider,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  createEdictCliProjectionProvider,
  createProjectionProfileResolver,
  createProjectionProviderRegistry,
  AmbyteProjectionError,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionError,
  ProjectionProfileResolverError,
  ProjectionProviderRegistryError,
  createGraftServer,
  startDaemonServer,
  startStdioServer,
};

export type {
  AnchorAffinityResult,
  BufferDiagnostic,
  BufferOutlineResult,
  BufferPoint,
  BufferRange,
  BufferSelection,
  ChangedRegion,
  DiagnosticsResult,
  FoldRegion,
  FoldRegionsResult,
  InjectionRegion,
  InjectionResult,
  NodeLookupResult,
  NodeSummary,
  RenameEditPreview,
  RenamePreviewResult,
  SelectionStepResult,
  SemanticSummaryKind,
  SemanticSummaryResult,
  StructuredBufferDiffResult,
  StructuredBufferFormat,
  SymbolOccurrence,
  SymbolOccurrencesResult,
  SyntaxClass,
  SyntaxSpan,
  SyntaxSpanResult,
  WarmProjectionBundleResult,
  WarmProjectionParseStatus,
  WarmProjectionBasis,
  AmbyteCoreProjection,
  AmbyteDiagnosticItem,
  AmbyteEchoReceiptProjection,
  AmbyteProjectionBundle,
  AmbyteProjectionCompilerContext,
  AmbyteProjectionDiagnostics,
  AmbyteProjectionEmit,
  AmbyteProjectionFailure,
  AmbyteProjectionProvider,
  AmbyteProjectionRequest,
  AmbyteProjectionSlot,
  AmbyteProjectionStatus,
  AmbyteProjectionTargetSettings,
  AmbyteTargetIrProjection,
  AmbyteSyntaxProjection,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictCoreProjection,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictDiagnosticItem,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictEchoReceiptProjection,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionBundle,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionCompilerContext,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionDiagnostics,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionEmit,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionFailure,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionProvider,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionRequest,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionSlot,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionStatus,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictProjectionTargetSettings,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictTargetIrProjection,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  EdictSyntaxProjection,
  WesleyDiagnosticItem,
  WesleyDigestItem,
  WesleyDigestProjection,
  WesleyProjectionBundle,
  WesleyProjectionDiagnostics,
  WesleyProjectionEmit,
  WesleyProjectionFailure,
  WesleyJsonObject,
  WesleyProjectionProvider,
  WesleyProjectionRequest,
  WesleyProjectionSlot,
  WesleyProjectionStatus,
  WesleySyntaxProjection,
  ProjectionProviderBinding,
  ProjectionProviderRegistration,
  ProjectionProviderRegistry,
  ProjectionProviderResolution,
  ProjectionAuthoritySlot,
} from "../operations/structured-buffer.js";

export type {
  ProjectionAuthorityResolution,
  ProjectionExtensionFallbackInput,
  ProjectionProfileExtension,
  ProjectionProfileExtensionInput,
  ProjectionProfileInput,
  ProjectionProfileResolver,
  ProjectionProfileResolverConfig,
  ProjectionRouteInput,
  ProjectionRoutingFailure,
  ProjectionRoutingFailureKind,
  ResolvedAuthorityContext,
} from "../operations/projection-profile-resolver.js";

export type {
  ProseProjection,
  ProseProjectionInput,
  ProseProjectionProvider,
} from "../operations/colorful-prose-projection.js";

export type {
  CreateColorfulCliProseProjectorOptions,
} from "../adapters/colorful-cli-prose-projector.js";

export type {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- re-export of the deprecated Edict alias kept for compatibility (#280)
  CreateEdictCliProjectionProviderOptions,
} from "../adapters/edict-cli-projection-provider.js";

export type {
  StartDaemonServerOptions,
} from "../mcp/daemon-server.js";

export type {
  CreateGraftServerOptions,
  GraftServer,
  McpToolResult,
} from "../mcp/server.js";

export type {
  McpToolName,
} from "../contracts/capabilities.js";

export type {
  RepoWorkspaceChangedSinceResult,
  RepoWorkspaceFileOutlineResult,
  RepoWorkspaceReadRangeResult,
  RepoWorkspaceRefusedResult,
  RepoWorkspaceSafeReadCacheHitResult,
  RepoWorkspaceSafeReadDiffResult,
  RepoWorkspaceSafeReadResult,
} from "../operations/repo-workspace.js";
