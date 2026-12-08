/**
 * `@flyingrobots/graft/browser`: the browser-safe, single-buffer core.
 *
 * Everything here needs only the parser and one buffer. It imports no Node
 * built-ins and none of the repository-level or process-level machinery
 * (git-warp, plumbing, the MCP SDK, Bijou, child processes). Call
 * `configureParserWasm` with your own wasm URLs or bytes before
 * `ensureParserReady`.
 *
 * Out of scope here: repository workspaces and history, and CLI-backed
 * projection providers. Inject your own `ambyteProjector` or `proseProjector`.
 */
export {
  ParserLanguageUnavailableError,
  ParserRuntimeNotReadyError,
  ParserWasmConfigurationError,
  configureParserWasm,
  ensureParserReady,
  isParserReady,
} from "../parser/runtime.js";
export type { ParserWasmSource, ParserWasmSources } from "../parser/runtime.js";
export {
  SUPPORTED_LANGS,
  SUPPORTED_OUTLINE_FORMATS,
  SUPPORTED_STRUCTURED_FORMATS,
  detectLang,
  detectOutlineFormat,
  detectStructuredFormat,
  isSupportedLang,
  isSupportedOutlineFormat,
  isSupportedStructuredFormat,
} from "../parser/lang.js";
export type {
  SupportedLang,
  SupportedOutlineFormat,
  SupportedStructuredFormat,
} from "../parser/lang.js";
export { classifyLeaf, collectSyntaxSpans } from "../highlight/syntax-classes.js";
export { StructuredBuffer } from "../operations/structured-buffer.js";
export {
  createProjectionBundle,
  createStructuredBuffer,
} from "../api/structured-buffer-factory.js";
export type {
  CreateProjectionBundleOptions,
  CreateStructuredBufferOptions,
} from "../api/structured-buffer-factory.js";
export {
  ProjectionProviderRegistryError,
  createProjectionProviderRegistry,
} from "../operations/projection-provider-registry.js";
export {
  ProjectionProfileResolverError,
  createProjectionProfileResolver,
} from "../operations/projection-profile-resolver.js";
export type * from "../operations/structured-buffer.js";
export type * from "../operations/projection-profile-resolver.js";
export type {
  ProseProjection,
  ProseProjectionInput,
  ProseProjectionProvider,
} from "../operations/colorful-prose-projection.js";
