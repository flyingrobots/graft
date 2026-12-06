// Scope normalization for the managed workspace store (G2.3).
//
// A scope descriptor is {root, include, exclude}. Normalization is a trust
// boundary: it either returns one canonical form or rejects the input.
//
// Posture:
// - Paths are workspace-relative, "/"-separated, and never contain "." or
//   ".." segments, empty segments, NUL, C0/DEL/C1 controls, bidi override or isolate characters, U+FEFF, or
//   backslashes.
// - Case is significant. Segments are compared byte-for-byte; no case folding.
// - Text must already be Unicode NFC and well-formed UTF-16. Non-NFC input is
//   rejected, not rewritten, so two spellings never alias one scope.
// - The root is a literal path (no glob metacharacters), canonically ""
//   (workspace root) or "a/b/" with a trailing slash.
// - include/exclude rules are deduplicated and ordered by UTF-8 byte order.
// - A leading "X:" (single ASCII letter and colon) is refused as a Windows
//   drive prefix. This deliberately also refuses valid POSIX names such as
//   "c:notes"; failing closed beats platform-dependent interpretation.
// - Glob syntax is NOT validated here (unbalanced "[" or "{", stray "?").
//   Rules are opaque strings checked only for path safety; syntax validation
//   is deferred to the scope algebra (G2.4), which returns `unknown` for
//   patterns it cannot prove.

export interface ScopeDescriptor {
  readonly root: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

export const SCOPE_REJECTIONS = [
  "NOT_OBJECT",
  "BAD_KEYS",
  "NOT_STRING",
  "NOT_ARRAY",
  "NON_STRING_RULE",
  "MALFORMED_UNICODE",
  "NOT_NFC",
  "CONTROL_CHARACTER",
  "C1_CONTROL_CHARACTER",
  "BIDI_CONTROL",
  "BYTE_ORDER_MARK",
  "BACKSLASH",
  "PATH_TOO_LONG",
  "TOO_MANY_RULES",
  "EMPTY_INCLUDE",
  "EMPTY_RULE",
  "ABSOLUTE_PATH",
  "DRIVE_QUALIFIED_PATH",
  "EMPTY_SEGMENT",
  "DOT_SEGMENT",
  "PARTIAL_GLOBSTAR",
  "GLOB_IN_ROOT",
] as const;

export type ScopeRejection = (typeof SCOPE_REJECTIONS)[number];

export type ScopeNormalization =
  | { readonly ok: true; readonly scope: ScopeDescriptor }
  | { readonly ok: false; readonly reason: ScopeRejection; readonly field: string };

export const MAX_SCOPE_PATH_BYTES = 4096;
export const MAX_SCOPE_RULES = 1024;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const encoder = new TextEncoder();

type Checked<T> = { readonly value: T } | { readonly reason: ScopeRejection; readonly field: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkText(text: string): ScopeRejection | null {
  if (LONE_SURROGATE.test(text)) return "MALFORMED_UNICODE";
  if (text.normalize("NFC") !== text) return "NOT_NFC";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) return "CONTROL_CHARACTER";
  if (/[\u0080-\u009f]/.test(text)) return "C1_CONTROL_CHARACTER";
  if (/[\u202a-\u202e\u2066-\u2069]/.test(text)) return "BIDI_CONTROL";
  if (text.includes("\uFEFF")) return "BYTE_ORDER_MARK";
  if (text.includes("\\")) return "BACKSLASH";
  if (encoder.encode(text).length > MAX_SCOPE_PATH_BYTES) return "PATH_TOO_LONG";
  return null;
}

function checkPath(text: string): ScopeRejection | null {
  const textReason = checkText(text);
  if (textReason !== null) return textReason;
  if (text.startsWith("/")) return "ABSOLUTE_PATH";
  if (/^[A-Za-z]:/.test(text)) return "DRIVE_QUALIFIED_PATH";
  return null;
}

/**
 * Validates one root-relative file path: the shared floor for scope
 * normalization and the opened-root pre-check (G2.5). Returns the rejection or
 * null. Glob characters are legal in a file name, so they are not checked.
 */
export function checkRootRelativePath(path: string): ScopeRejection | null {
  if (path === "") return "EMPTY_RULE";
  const pathReason = checkPath(path);
  if (pathReason !== null) return pathReason;
  for (const segment of path.split("/")) {
    if (segment === "") return "EMPTY_SEGMENT";
    if (segment === "." || segment === "..") return "DOT_SEGMENT";
  }
  return null;
}

function checkSegments(segments: readonly string[], glob: boolean): ScopeRejection | null {
  for (const segment of segments) {
    if (segment === "") return "EMPTY_SEGMENT";
    if (segment === "." || segment === "..") return "DOT_SEGMENT";
    if (glob) {
      if (segment.includes("**") && segment !== "**") return "PARTIAL_GLOBSTAR";
    } else if (/[*?[\]{}]/.test(segment)) {
      return "GLOB_IN_ROOT";
    }
  }
  return null;
}

function normalizeRoot(value: unknown): Checked<string> {
  const field = "root";
  if (typeof value !== "string") return { reason: "NOT_STRING", field };
  const pathReason = checkPath(value);
  if (pathReason !== null) return { reason: pathReason, field };
  if (value === "") return { value: "" };
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  const segmentReason = checkSegments(trimmed.split("/"), false);
  if (segmentReason !== null) return { reason: segmentReason, field };
  const canonical = `${trimmed}/`;
  // The limit applies to the canonical form (with its trailing "/"), so a
  // root that fits only before the slash is rejected, keeping normalization idempotent.
  if (encoder.encode(canonical).length > MAX_SCOPE_PATH_BYTES) return { reason: "PATH_TOO_LONG", field };
  return { value: canonical };
}

function normalizeRules(value: unknown, field: string, allowEmptySet: boolean): Checked<string[]> {
  if (!Array.isArray(value)) return { reason: "NOT_ARRAY", field };
  if (value.length > MAX_SCOPE_RULES) return { reason: "TOO_MANY_RULES", field };
  if (value.length === 0 && !allowEmptySet) return { reason: "EMPTY_INCLUDE", field };
  const seen = new Set<string>();
  for (const rule of value as unknown[]) {
    if (typeof rule !== "string") return { reason: "NON_STRING_RULE", field };
    if (rule === "") return { reason: "EMPTY_RULE", field };
    const pathReason = checkPath(rule) ?? checkSegments(rule.split("/"), true);
    if (pathReason !== null) return { reason: pathReason, field };
    seen.add(rule);
  }
  return { value: [...seen].sort(compareUtf8) };
}

/** Orders strings by their UTF-8 bytes (equals code point order), never UTF-16 units. */
export function compareUtf8(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

const KEYS = ["exclude", "include", "root"];

export function normalizeScopeDescriptor(input: unknown): ScopeNormalization {
  if (!isRecord(input)) return { ok: false, reason: "NOT_OBJECT", field: "scope" };
  const keys = Object.keys(input).sort();
  if (keys.length !== KEYS.length || keys.some((k, i) => k !== KEYS[i])) {
    return { ok: false, reason: "BAD_KEYS", field: "scope" };
  }
  const root = normalizeRoot(input["root"]);
  if ("reason" in root) return { ok: false, ...root };
  const include = normalizeRules(input["include"], "include", false);
  if ("reason" in include) return { ok: false, ...include };
  const exclude = normalizeRules(input["exclude"], "exclude", true);
  if ("reason" in exclude) return { ok: false, ...exclude };
  return { ok: true, scope: { root: root.value, include: include.value, exclude: exclude.value } };
}
