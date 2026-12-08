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
  // Rust (anonymous tokens named by the Rust grammar)
  "crate",
  "dyn",
  "fn",
  "impl",
  "loop",
  "macro_rules!",
  "match",
  "mod",
  "move",
  "mut",
  "pub",
  "ref",
  "struct",
  "trait",
  "unsafe",
  "use",
  "where",
  // Python
  "and",
  "def",
  "elif",
  "except",
  "from",
  "global",
  "is",
  "is not",
  "not in",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "with",
  // Go
  "chan",
  "defer",
  "fallthrough",
  "func",
  "go",
  "interface",
  "map",
  "package",
  "range",
  "select",
]);

const COMMENT_TYPES = new Set(["comment", "line_comment", "block_comment"]);
const STRING_TYPES = new Set([
  "string",
  "template_string",
  "regex",
  "string_literal",
  "raw_string_literal",
  "char_literal",
  "interpreted_string_literal",
  "rune_literal",
]);
const NUMBER_TYPES = new Set(["number", "number_literal", "integer", "float", "integer_literal", "float_literal", "int_literal", "imaginary_literal"]);

/** Nodes classified as one span, without descending into their children. */
function isWholeSpanType(type: string): boolean {
  return COMMENT_TYPES.has(type) || STRING_TYPES.has(type);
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

function roleForIdentifier(node: Parser.SyntaxNode): SyntaxClass {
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
      || parent.type === "struct_item"
      || parent.type === "enum_item"
      || parent.type === "trait_item"
      || parent.type === "type_item"
    ) {
      return "type";
    }
    if (
      parent.type === "function_declaration"
      || parent.type === "function_item"
      || parent.type === "function_signature_item"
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

export function classifyLeaf(node: Parser.SyntaxNode): SyntaxClass | null {
  if (COMMENT_TYPES.has(node.type)) {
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
  if (STRING_TYPES.has(node.type)) {
    return "string";
  }
  if (NUMBER_TYPES.has(node.type)) {
    return "number";
  }
  if (isIdentifierType(node.type)) {
    return roleForIdentifier(node);
  }
  if (node.type === "primitive_type") {
    return "type";
  }
  if (node.type === "field_identifier") {
    return "property";
  }
  if (node.type === "self" || node.type === "none" || node.type === "true" || node.type === "false") {
    return "keyword";
  }
  if (!node.isNamed()) {
    if (KEYWORDS.has(node.type)) {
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
): SyntaxSpan[] {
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
      isWholeSpanType(node.type)
      && comparePoints(currentRange.start, currentRange.end) < 0
    ) {
      const className = classifyLeaf(node);
      if (className !== null) {
        spans.push({ className, range: currentRange, text: node.text });
      }
      continue;
    }
    if (isLeaf(node)) {
      const className = classifyLeaf(node);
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
