// Scope normalization for the managed workspace store (G2.3).
//
// A scope descriptor is {root, include, exclude}. Normalization is a trust
// boundary: it either returns one canonical form or rejects the input.
//
// Posture:
// - Paths are workspace-relative, "/"-separated, and never contain "." or
//   ".." segments, empty segments, NUL, C0/DEL controls, or backslashes.
// - Case is significant. Segments are compared byte-for-byte; no case folding.
// - Text must already be Unicode NFC and well-formed UTF-16. Non-NFC input is
//   rejected, not rewritten, so two spellings never alias one scope.
// - The root is a literal path (no glob metacharacters), canonically ""
//   (workspace root) or "a/b/" with a trailing slash.
// - include/exclude rules are deduplicated and ordered by UTF-8 byte order.

export interface ScopeDescriptor {
  readonly root: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

export type ScopeNormalization =
  | { readonly ok: true; readonly scope: ScopeDescriptor }
  | { readonly ok: false; readonly reason: string };

const MAX_PATH_BYTES = 4096;
const MAX_RULES = 1024;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkText(text: string, label: string): string | null {
  if (LONE_SURROGATE.test(text)) return `${label}: not well-formed Unicode`;
  if (text.normalize("NFC") !== text) return `${label}: not NFC-normalized`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) return `${label}: contains a control character`;
  if (text.includes("\\")) return `${label}: contains a backslash`;
  if (encoder.encode(text).length > MAX_PATH_BYTES) return `${label}: too long`;
  return null;
}

function checkSegments(segments: readonly string[], label: string, glob: boolean): string | null {
  for (const segment of segments) {
    if (segment === "") return `${label}: empty segment`;
    if (segment === "." || segment === "..") return `${label}: dot segment`;
    if (glob) {
      if (segment.includes("**") && segment !== "**") return `${label}: partial globstar`;
    } else if (/[*?[\]{}]/.test(segment)) {
      return `${label}: glob metacharacter in literal path`;
    }
  }
  return null;
}

function normalizeRoot(value: unknown): { root: string } | { error: string } {
  if (typeof value !== "string") return { error: "root: not a string" };
  const textError = checkText(value, "root");
  if (textError !== null) return { error: textError };
  if (value === "") return { root: "" };
  if (value.startsWith("/")) return { error: "root: absolute path" };
  if (/^[A-Za-z]:/.test(value)) return { error: "root: drive-qualified path" };
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  const segmentError = checkSegments(trimmed.split("/"), "root", false);
  if (segmentError !== null) return { error: segmentError };
  return { root: `${trimmed}/` };
}

function normalizeRules(value: unknown, label: string, allowEmptySet: boolean): { rules: string[] } | { error: string } {
  if (!Array.isArray(value)) return { error: `${label}: not an array` };
  if (value.length > MAX_RULES) return { error: `${label}: too many rules` };
  if (value.length === 0 && !allowEmptySet) return { error: `${label}: empty` };
  const seen = new Set<string>();
  for (const rule of value as unknown[]) {
    if (typeof rule !== "string") return { error: `${label}: non-string rule` };
    if (rule === "") return { error: `${label}: empty rule` };
    const textError = checkText(rule, label);
    if (textError !== null) return { error: textError };
    if (rule.startsWith("/")) return { error: `${label}: absolute path` };
    if (/^[A-Za-z]:/.test(rule)) return { error: `${label}: drive-qualified path` };
    const segmentError = checkSegments(rule.split("/"), label, true);
    if (segmentError !== null) return { error: segmentError };
    seen.add(rule);
  }
  return { rules: [...seen].sort(compareUtf8) };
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
  if (!isRecord(input)) return { ok: false, reason: "scope: not an object" };
  const keys = Object.keys(input).sort();
  if (keys.length !== KEYS.length || keys.some((k, i) => k !== KEYS[i])) {
    return { ok: false, reason: "scope: keys must be exactly root, include, exclude" };
  }
  const root = normalizeRoot(input["root"]);
  if ("error" in root) return { ok: false, reason: root.error };
  const include = normalizeRules(input["include"], "include", false);
  if ("error" in include) return { ok: false, reason: include.error };
  const exclude = normalizeRules(input["exclude"], "exclude", true);
  if ("error" in exclude) return { ok: false, reason: exclude.error };
  return { ok: true, scope: { root: root.root, include: include.rules, exclude: exclude.rules } };
}
