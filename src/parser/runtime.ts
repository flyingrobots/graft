import Parser from "web-tree-sitter";
import { detectLang, SUPPORTED_LANGS } from "./lang.js";
import type { SupportedLang } from "./lang.js";
import { fileUrlToPath } from "./file-url.js";

/**
 * Where a wasm binary comes from: a URL or path string, a `URL`, raw bytes, or
 * a function that produces one of those (lazy, may be async). Browsers inject
 * their own; Node falls back to the bundled grammars.
 */
export type ParserWasmSource =
  | string
  | URL
  | Uint8Array
  | (() => string | URL | Uint8Array | Promise<string | URL | Uint8Array>);

export interface ParserWasmSources {
  /** The `web-tree-sitter` runtime (`tree-sitter.wasm`). */
  readonly runtime?: ParserWasmSource | undefined;
  /** Grammar wasm per language. Only the supplied languages are loaded. */
  readonly languages?: Partial<Record<SupportedLang, ParserWasmSource>> | undefined;
}

type ParserRuntime = Partial<Record<SupportedLang, Parser.Language>>;

const NODE_DEFAULT_GRAMMARS: Readonly<Record<SupportedLang, string>> = {
  ts: "tree-sitter-wasms/out/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-wasms/out/tree-sitter-tsx.wasm",
  js: "tree-sitter-wasms/out/tree-sitter-javascript.wasm",
  rust: "tree-sitter-wasms/out/tree-sitter-rust.wasm",
  graphql: "tree-sitter-graphql-grammar-wasm/grammar.wasm",
  python: "tree-sitter-wasms/out/tree-sitter-python.wasm",
  go: "tree-sitter-wasms/out/tree-sitter-go.wasm",
  json: "tree-sitter-wasms/out/tree-sitter-json.wasm",
  toml: "tree-sitter-wasms/out/tree-sitter-toml.wasm",
  yaml: "tree-sitter-wasms/out/tree-sitter-yaml.wasm",
};

let injectedSources: ParserWasmSources | null = null;
let parserRuntime: ParserRuntime | null = null;
let parserRuntimePromise: Promise<ParserRuntime> | null = null;

export class ParserWasmConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParserWasmConfigurationError";
  }
}

export class ParserLanguageUnavailableError extends Error {
  constructor(readonly language: SupportedLang) {
    super(`No wasm grammar was supplied for "${language}".`);
    this.name = "ParserLanguageUnavailableError";
  }
}

/**
 * Supply the wasm binaries before the first parser use. Required in browsers;
 * optional in Node, where the bundled grammars are the default. Throws once the
 * parser runtime has started loading, so a late call cannot be silently ignored.
 */
export function configureParserWasm(sources: ParserWasmSources): void {
  if (parserRuntimePromise !== null || parserRuntime !== null) {
    throw new ParserWasmConfigurationError(
      "Parser wasm sources must be configured before the parser runtime starts loading.",
    );
  }
  injectedSources = sources;
}

export class ParserRuntimeNotReadyError extends Error {
  constructor() {
    super(
      "Parser runtime is not ready; await ensureParserReady() before synchronous structured parsing.",
    );
    this.name = "ParserRuntimeNotReadyError";
  }
}

function nodeDefaultSource(specifier: string): string {
  // Node resolves bundled grammars; a browser bundle never reaches this call
  // because its caller injects sources through `configureParserWasm`.
  if (typeof import.meta.resolve !== "function") {
    throw new ParserWasmConfigurationError(
      "This host cannot locate the bundled grammars; call configureParserWasm with your own wasm sources.",
    );
  }
  return fileUrlToPath(import.meta.resolve(specifier));
}

async function resolveSource(source: ParserWasmSource): Promise<string | Uint8Array> {
  const value = typeof source === "function" ? await source() : source;
  // A `file:` URL becomes a native path (Node's fs cannot read the URL string);
  // http(s) URLs and bytes are untouched.
  return value instanceof Uint8Array ? value : fileUrlToPath(value);
}

async function initRuntime(source: ParserWasmSource | undefined): Promise<void> {
  if (source === undefined) {
    await Parser.init();
    return;
  }
  const resolved = await resolveSource(source);
  await (typeof resolved === "string"
    ? Parser.init({ locateFile: () => resolved })
    : Parser.init({ wasmBinary: resolved }));
}

async function loadParserRuntime(): Promise<ParserRuntime> {
  if (parserRuntime !== null) {
    return parserRuntime;
  }
  if (parserRuntimePromise !== null) {
    return parserRuntimePromise;
  }

  const sources = injectedSources;
  parserRuntimePromise = (async () => {
    await initRuntime(sources?.runtime);
    const entries: [SupportedLang, ParserWasmSource][] = sources === null
      ? SUPPORTED_LANGS.map((lang) => [lang, nodeDefaultSource(NODE_DEFAULT_GRAMMARS[lang])])
      : (Object.entries(sources.languages ?? {}) as [SupportedLang, ParserWasmSource][]);
    // One at a time: web-tree-sitter 0.20.8 races when grammars load
    // concurrently on Node 20.11 ("bad export type for
    // tree_sitter_<lang>_external_scanner_create"). Browsers share this path.
    const loaded: (readonly [SupportedLang, Parser.Language])[] = [];
    for (const [lang, source] of entries) {
      loaded.push([lang, await Parser.Language.load(await resolveSource(source))] as const);
    }
    return Object.fromEntries(loaded) as ParserRuntime;
  })();

  try {
    parserRuntime = await parserRuntimePromise;
    return parserRuntime;
  } catch (error) {
    parserRuntimePromise = null;
    throw error;
  }
}

function requireParserRuntime(): ParserRuntime {
  if (parserRuntime === null) {
    void loadParserRuntime().catch(() => {
      // Best-effort warmup: awaited parser entry points surface init errors.
    });
    throw new ParserRuntimeNotReadyError();
  }
  return parserRuntime;
}

function languageFor(
  runtime: ParserRuntime,
  format: SupportedLang,
): Parser.Language {
  const language = runtime[format];
  if (language === undefined) {
    throw new ParserLanguageUnavailableError(format);
  }
  return language;
}

export interface ParsedTree {
  readonly format: SupportedLang;
  readonly parser: Parser;
  readonly tree: Parser.Tree;
  readonly root: Parser.SyntaxNode;
  readonly source: string;
  delete(): void;
}

function parseStructuredTreeWithRuntime(
  runtime: ParserRuntime,
  format: SupportedLang,
  source: string,
): ParsedTree {
  // Resolve the grammar first: a missing one must not leave a parser allocated.
  const language = languageFor(runtime, format);
  const parser = new Parser();
  let tree: Parser.Tree;
  try {
    parser.setLanguage(language);
    tree = parser.parse(source);
  } catch (error) {
    parser.delete();
    throw error;
  }
  const root = tree.rootNode;

  return {
    format,
    parser,
    tree,
    root,
    source,
    delete() {
      tree.delete();
      parser.delete();
    },
  };
}

export async function ensureParserReady(): Promise<void> {
  await loadParserRuntime();
}

export function isParserReady(): boolean {
  return parserRuntime !== null;
}

export function parseStructuredTree(
  format: SupportedLang,
  source: string,
): ParsedTree {
  return parseStructuredTreeWithRuntime(requireParserRuntime(), format, source);
}

export async function parseStructuredTreeAsync(
  format: SupportedLang,
  source: string,
): Promise<ParsedTree> {
  return parseStructuredTreeWithRuntime(await loadParserRuntime(), format, source);
}

export function parseStructuredTreeForFile(
  filePath: string,
  source: string,
): ParsedTree | null {
  const format = detectLang(filePath);
  if (format === null) {
    return null;
  }
  return parseStructuredTree(format, source);
}

export async function parseStructuredTreeForFileAsync(
  filePath: string,
  source: string,
): Promise<ParsedTree | null> {
  const format = detectLang(filePath);
  if (format === null) {
    return null;
  }
  return parseStructuredTreeAsync(format, source);
}
