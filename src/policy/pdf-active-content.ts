// ---------------------------------------------------------------------------
// PDF active-content screen. Finds PDF names that introduce scripts, launch
// actions, embedded files, rich media, forms that submit or import data, or
// automatic actions. It reads uncompressed bytes only: names inside
// compressed object streams are not seen. The converter sandbox, not this
// screen, guarantees that active content cannot reach the network.
// ---------------------------------------------------------------------------

const ACTIVE_CONTENT_NAMES: ReadonlySet<string> = new Set([
  "AA",
  "EmbeddedFile",
  "EmbeddedFiles",
  "ImportData",
  "JS",
  "JavaScript",
  "Launch",
  "OpenAction",
  "RichMedia",
  "SubmitForm",
  "XFA",
]);

// PDF delimiter and whitespace bytes end a name (ISO 32000-1, 7.2.2).
const NAME_TERMINATORS: ReadonlySet<number> = new Set(
  // NUL, HT, LF, FF, CR, space, ( ) < > [ ] { } / %
  [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25],
);

const SOLIDUS = 0x2f;
const NUMBER_SIGN = 0x23;

function hexValue(byte: number | undefined): number | null {
  if (byte === undefined) return null;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return null;
}

/**
 * Return the active-content names (with a leading solidus) present in the
 * uncompressed bytes of a PDF, each once, sorted.
 */
export function findPdfActiveContent(bytes: Uint8Array): string[] {
  const found = new Set<string>();
  let i = 0;
  while (i < bytes.length) {
    if (bytes[i] !== SOLIDUS) {
      i += 1;
      continue;
    }
    i += 1;
    let name = "";
    while (i < bytes.length) {
      const byte = bytes[i];
      if (byte === undefined || NAME_TERMINATORS.has(byte)) break;
      if (byte === NUMBER_SIGN) {
        const high = hexValue(bytes[i + 1]);
        const low = hexValue(bytes[i + 2]);
        if (high !== null && low !== null) {
          name += String.fromCharCode(high * 16 + low);
          i += 3;
          continue;
        }
      }
      name += String.fromCharCode(byte);
      i += 1;
    }
    if (ACTIVE_CONTENT_NAMES.has(name)) found.add(`/${name}`);
  }
  return [...found].sort();
}
