import type Parser from "web-tree-sitter";

/*
 * Browser-safe syntax classification. This module is shared by the Node-side
 * structured buffer API and the `@flyingrobots/graft/browser` entry point, so
 * both produce the same classes. It must import nothing but types.
 */

export type SyntaxClass =
  | "comment"
  | "function"
  | "keyword"
  | "number"
  | "operator"
  | "property"
  | "punctuation"
  | "string"
  | "type"
  | "variable";

export interface SyntaxPoint {
  readonly row: number;
  readonly column: number;
}

export interface SyntaxRange {
  readonly start: SyntaxPoint;
  readonly end: SyntaxPoint;
}

export interface SyntaxSpan {
  readonly className: SyntaxClass;
  readonly range: SyntaxRange;
  readonly text: string;
}

export function isIdentifierType(type: string): boolean {
  return type === "identifier"
    || type === "property_identifier"
    || type === "private_property_identifier"
    || type === "type_identifier";
}

function comparePoints(left: SyntaxPoint, right: SyntaxPoint): number {
  if (left.row !== right.row) {
    return left.row - right.row;
  }
  return left.column - right.column;
}

function nodeRange(node: Parser.SyntaxNode): SyntaxRange {
  return {
    start: { row: node.startPosition.row, column: node.startPosition.column },
    end: { row: node.endPosition.row, column: node.endPosition.column },
  };
}

function rangeOverlaps(left: SyntaxRange, right: SyntaxRange): boolean {
  return comparePoints(left.start, right.end) < 0 && comparePoints(right.start, left.end) < 0;
}

const KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "private",
  "protected",
  "public",
  "readonly",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "var",
  "void",
  "while",
  "yield",
]);

/**
 * Syntax classification stays exactly as it was for TypeScript, JavaScript and
 * every other grammar not listed here. A language listed in `PROFILES` adds its
 * own node types and keywords on top of that base; nothing leaks across languages.
 */
interface LanguageProfile {
  readonly comments: ReadonlySet<string>;
  readonly strings: ReadonlySet<string>;
  readonly numbers: ReadonlySet<string>;
  readonly keywords: ReadonlySet<string>;
  /** Named leaf node types that are keywords (`self`, `None`). */
  readonly keywordLeaves: ReadonlySet<string>;
  /** Declaration node types whose name is a type, and whose name is a function. */
  readonly typeParents: ReadonlySet<string>;
  readonly functionParents: ReadonlySet<string>;
  readonly primitiveTypes: boolean;
  readonly fieldIdentifiers: boolean;
}

const BASE_COMMENTS = new Set(["comment"]);
const BASE_STRINGS = new Set(["string", "template_string", "regex"]);
const BASE_NUMBERS = new Set(["number", "number_literal", "integer", "float"]);
const NO_TYPES: ReadonlySet<string> = new Set();

const BASE_PROFILE: LanguageProfile = {
  comments: BASE_COMMENTS,
  strings: BASE_STRINGS,
  numbers: BASE_NUMBERS,
  keywords: KEYWORDS,
  keywordLeaves: NO_TYPES,
  typeParents: NO_TYPES,
  functionParents: NO_TYPES,
  primitiveTypes: false,
  fieldIdentifiers: false,
};

function extend(base: ReadonlySet<string>, extra: readonly string[]): ReadonlySet<string> {
  return new Set([...base, ...extra]);
}

const RUST_KEYWORDS = new Set(["crate", "dyn", "fn", "impl", "loop", "macro_rules!", "match", "mod", "move", "mut", "pub", "ref", "struct", "trait", "unsafe", "use", "where"]);
const PYTHON_KEYWORDS = new Set(["and", "def", "elif", "except", "from", "global", "is", "is not", "not in", "lambda", "nonlocal", "not", "or", "pass", "raise", "with"]);
const GO_KEYWORDS = new Set(["chan", "defer", "fallthrough", "func", "go", "interface", "map", "package", "range", "select", "struct"]);

const PROFILES: Readonly<Record<string, LanguageProfile>> = {
  rust: {
    comments: extend(BASE_COMMENTS, ["line_comment", "block_comment"]),
    strings: extend(BASE_STRINGS, ["string_literal", "raw_string_literal", "char_literal"]),
    numbers: extend(BASE_NUMBERS, ["integer_literal", "float_literal"]),
    keywords: extend(KEYWORDS, [...RUST_KEYWORDS]),
    keywordLeaves: new Set(["self"]),
    typeParents: new Set(["struct_item", "enum_item", "trait_item", "type_item"]),
    functionParents: new Set(["function_item", "function_signature_item"]),
    primitiveTypes: true,
    fieldIdentifiers: true,
  },
  python: {
    ...BASE_PROFILE,
    keywords: extend(KEYWORDS, [...PYTHON_KEYWORDS]),
    keywordLeaves: new Set(["none", "true", "false"]),
  },
  go: {
    ...BASE_PROFILE,
    strings: extend(BASE_STRINGS, ["interpreted_string_literal", "raw_string_literal", "rune_literal"]),
    numbers: extend(BASE_NUMBERS, ["int_literal", "float_literal", "imaginary_literal"]),
    keywords: extend(KEYWORDS, [...GO_KEYWORDS]),
  },
};

function profileFor(lang: string | undefined): LanguageProfile {
  return (lang !== undefined && Object.hasOwn(PROFILES, lang) ? PROFILES[lang] : undefined) ?? BASE_PROFILE;
}

/** Nodes classified as one span, without descending into their children. */
function isWholeSpanType(type: string, profile: LanguageProfile): boolean {
  return profile.comments.has(type) || profile.strings.has(type);
}

const OPERATORS = new Set([
  "=",
  "=>",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&&",
  "||",
  "??",
  "!",
  "!=",
  "!==",
  "==",
  "===",
  "<",
  "<=",
  ">",
  ">=",
  ".",
  "?.",
  ":",
  "|",
  "&",
]);

const PUNCTUATION = new Set(["(", ")", "{", "}", "[", "]", ";", ","]);

function isLeaf(node: Parser.SyntaxNode): boolean {
  return node.childCount === 0;
}

function roleForIdentifier(node: Parser.SyntaxNode, profile: LanguageProfile): SyntaxClass {
  const parent = node.parent;
  if (parent === null) {
    return node.type === "type_identifier" ? "type" : "variable";
  }
  const nameField = parent.childForFieldName("name");
  if (nameField !== null && nameField.id === node.id) {
    if (
      parent.type === "class_declaration"
      || parent.type === "interface_declaration"
      || parent.type === "type_alias_declaration"
      || parent.type === "enum_declaration"
      || profile.typeParents.has(parent.type)
    ) {
      return "type";
    }
    if (
      parent.type === "function_declaration"
      || profile.functionParents.has(parent.type)
      || parent.type === "generator_function_declaration"
      || parent.type === "method_definition"
      || parent.type === "function"
      || parent.type === "arrow_function"
    ) {
      return "function";
    }
  }
  if (node.type === "property_identifier" || parent.type === "member_expression" || parent.type === "pair") {
    return "property";
  }
  if (node.type === "type_identifier" || parent.type.includes("type")) {
    return "type";
  }
  return "variable";
}

export function classifyLeaf(node: Parser.SyntaxNode, lang?: string): SyntaxClass | null {
  const profile = profileFor(lang);
  if (profile.comments.has(node.type)) {
    return "comment";
  }
  if (node.parent?.type.includes("type") === true) {
    if (node.type === "type_identifier" || /^[A-Z]/.test(node.text)) {
      return "type";
    }
    if (new Set(["string", "number", "boolean", "unknown", "never", "void", "any"]).has(node.text)) {
      return "type";
    }
  }
  if (profile.strings.has(node.type)) {
    return "string";
  }
  if (profile.numbers.has(node.type)) {
    return "number";
  }
  if (isIdentifierType(node.type)) {
    return roleForIdentifier(node, profile);
  }
  if (profile.primitiveTypes && node.type === "primitive_type") {
    return "type";
  }
  if (profile.fieldIdentifiers && node.type === "field_identifier") {
    return "property";
  }
  if (profile.keywordLeaves.has(node.type)) {
    return "keyword";
  }
  if (!node.isNamed()) {
    if (profile.keywords.has(node.type)) {
      return "keyword";
    }
    if (PUNCTUATION.has(node.type)) {
      return "punctuation";
    }
    if (OPERATORS.has(node.type)) {
      return "operator";
    }
  }
  return null;
}

/** Collect classified leaf spans under `root`, sorted by start then end. */
export function collectSyntaxSpans(
  root: Parser.SyntaxNode,
  viewport?: SyntaxRange,
  lang?: string,
): SyntaxSpan[] {
  const profile = profileFor(lang);
  const spans: SyntaxSpan[] = [];
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) {
      continue;
    }
    const currentRange = nodeRange(node);
    if (viewport !== undefined && !rangeOverlaps(currentRange, viewport)) {
      continue;
    }
    if (
      isWholeSpanType(node.type, profile)
      && comparePoints(currentRange.start, currentRange.end) < 0
    ) {
      const className = classifyLeaf(node, lang);
      if (className !== null) {
        spans.push({ className, range: currentRange, text: node.text });
      }
      continue;
    }
    if (isLeaf(node)) {
      const className = classifyLeaf(node, lang);
      if (className !== null && comparePoints(currentRange.start, currentRange.end) < 0) {
        spans.push({ className, range: currentRange, text: node.text });
      }
      continue;
    }
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  spans.sort((left, right) => {
    const startCompare = comparePoints(left.range.start, right.range.start);
    if (startCompare !== 0) {
      return startCompare;
    }
    return comparePoints(left.range.end, right.range.end);
  });
  return spans;
}
