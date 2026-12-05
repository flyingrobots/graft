import * as crypto from "node:crypto";
import { encodeCanonicalCbor, type CborValue } from "../echo/canonical-cbor.js";

/**
 * Typed public IDs frozen by the G0 workspace-store contract:
 * typed prefix + lowercase unpadded base32 of the first 128 bits of
 * SHA-256(deterministic CBOR), or of 128 random bits for non-derived kinds.
 */
export const ID_KINDS = {
  workspace: { prefix: "ws_" },
  incarnation: { prefix: "wi_" },
  view: { prefix: "wv_" },
  trackingScope: { prefix: "ts_" },
  historyBinding: { prefix: "hb_" },
  historyStore: { prefix: "hs_" },
  consentAuthority: { prefix: "ca_" },
  operationPlan: { prefix: "op_" },
} as const;

export type IdKind = keyof typeof ID_KINDS;

export const ID_DIGEST_BYTES = 16;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BODY_LENGTH = Math.ceil((ID_DIGEST_BYTES * 8) / 5);
const PREFIX_LENGTH = 3;

export type IdCodecErrorCode = "MALFORMED" | "UNKNOWN_PREFIX" | "KIND_MISMATCH" | "BAD_DIGEST_LENGTH";

export class IdCodecError extends Error {
  readonly code: IdCodecErrorCode;
  constructor(code: IdCodecErrorCode, message: string) {
    super(message);
    this.name = "IdCodecError";
    this.code = code;
  }
}

export interface DecodedId {
  readonly kind: IdKind;
  readonly digest: Uint8Array;
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += ALPHABET.charAt((value << (5 - bits)) & 31);
  }
  return out;
}

function base32DecodeCanonical(body: string): Uint8Array {
  if (body.length !== BODY_LENGTH) {
    throw new IdCodecError("MALFORMED", "ID body has the wrong length");
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of body) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) {
      throw new IdCodecError("MALFORMED", "ID body contains a character outside the base32 alphabet");
    }
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  if ((value & ((1 << bits) - 1)) !== 0) {
    throw new IdCodecError("MALFORMED", "ID body has non-zero trailing bits");
  }
  return Uint8Array.from(out);
}

export function encodeTypedId(kind: IdKind, digest: Uint8Array): string {
  if (digest.length !== ID_DIGEST_BYTES) {
    throw new IdCodecError("BAD_DIGEST_LENGTH", `ID digest must be exactly ${String(ID_DIGEST_BYTES)} bytes`);
  }
  return `${ID_KINDS[kind].prefix}${base32Encode(digest)}`;
}

export function deriveTypedId(kind: IdKind, preimage: CborValue): string {
  const digest = crypto.createHash("sha256").update(encodeCanonicalCbor(preimage)).digest();
  return encodeTypedId(kind, digest.subarray(0, ID_DIGEST_BYTES));
}

export function generateTypedId(
  kind: IdKind,
  randomBytes: (size: number) => Uint8Array = crypto.randomBytes,
): string {
  return encodeTypedId(kind, randomBytes(ID_DIGEST_BYTES));
}

/** Checked decode: exact canonical form only; throws IdCodecError otherwise. */
export function decodeTypedId(id: string, expected?: IdKind): DecodedId {
  if (typeof id !== "string" || id.length < PREFIX_LENGTH) {
    throw new IdCodecError("MALFORMED", "ID is too short");
  }
  const prefix = id.slice(0, PREFIX_LENGTH);
  const kind = (Object.keys(ID_KINDS) as IdKind[]).find((k) => ID_KINDS[k].prefix === prefix);
  if (kind === undefined) {
    throw new IdCodecError("UNKNOWN_PREFIX", "ID has an unknown type prefix");
  }
  if (expected !== undefined && kind !== expected) {
    throw new IdCodecError("KIND_MISMATCH", `expected a ${expected} ID`);
  }
  return { kind, digest: base32DecodeCanonical(id.slice(PREFIX_LENGTH)) };
}
