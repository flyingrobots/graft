import { describe, expect, it } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { encodeCanonicalCbor, type CborValue } from "../../../src/echo/canonical-cbor.js";
import {
  ID_KINDS,
  IdCodecError,
  decodeTypedId,
  deriveTypedId,
  encodeTypedId,
  generateTypedId,
  type IdKind,
} from "../../../src/identity/id-codec.js";

interface DerivedVector {
  readonly case: string;
  readonly prefix: string;
  readonly canonicalPreimage: CborValue;
  readonly canonicalCborHex: string;
  readonly sha256Hex: string;
  readonly expectedId: string;
}

const VECTORS = JSON.parse(
  fs.readFileSync("schemas/graft-workspace-store-slice0.vectors.json", "utf8"),
) as {
  identityVectors: DerivedVector[];
  stableViewVectors: DerivedVector[];
  trackingScopeVectors: DerivedVector[];
};
const DERIVED = [
  ...VECTORS.identityVectors,
  ...VECTORS.stableViewVectors,
  ...VECTORS.trackingScopeVectors,
];
const KINDS = Object.keys(ID_KINDS) as IdKind[];

// mulberry32: full-period 32-bit generator with well-mixed low and high bits.
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

function bytesFrom(next: () => number, n: number): Buffer {
  return Buffer.from(Array.from({ length: n }, () => next() & 255));
}

describe("typed ID codec: G0 contract vectors", () => {
  it("derives every frozen ID from its preimage and decodes it back to the SHA-256 prefix", () => {
    expect(DERIVED.length).toBeGreaterThan(0);
    for (const vector of DERIVED) {
      const kind = KINDS.find((k) => ID_KINDS[k].prefix === vector.prefix);
      expect(kind, vector.case).toBeDefined();
      const id = deriveTypedId(kind!, vector.canonicalPreimage);
      expect(id).toBe(vector.expectedId);
      const decoded = decodeTypedId(vector.expectedId, kind);
      expect(Buffer.from(decoded.digest).toString("hex")).toBe(vector.sha256Hex.slice(0, 32));
      expect(Buffer.from(encodeCanonicalCbor(vector.canonicalPreimage)).toString("hex"))
        .toBe(vector.canonicalCborHex);
    }
  });
});

describe("typed ID codec: round trip", () => {
  it("round-trips arbitrary 128-bit digests for every kind", () => {
    const next = prng(104);
    for (let i = 0; i < 500; i++) {
      const kind = KINDS[i % KINDS.length]!;
      const digest = bytesFrom(next, 16);
      const id = encodeTypedId(kind, digest);
      const decoded = decodeTypedId(id);
      expect(decoded.kind).toBe(kind);
      expect(Buffer.from(decoded.digest).equals(digest)).toBe(true);
      expect(encodeTypedId(decoded.kind, decoded.digest)).toBe(id);
    }
  });

  it("generates IDs from injected randomness that decode to that randomness", () => {
    const bytes = Buffer.alloc(16, 0xab);
    const id = generateTypedId("incarnation", () => bytes);
    expect(decodeTypedId(id, "incarnation").digest).toEqual(new Uint8Array(bytes));
  });

  it("derivation is deterministic and sensitive to every preimage element", () => {
    const base: CborValue = ["x", 1, ["a", "b"]];
    expect(deriveTypedId("workspace", base)).toBe(deriveTypedId("workspace", base));
    expect(deriveTypedId("workspace", ["x", 1, ["a", "c"]])).not.toBe(deriveTypedId("workspace", base));
    expect(deriveTypedId("workspace", ["x", 1, ["b", "a"]])).not.toBe(deriveTypedId("workspace", base));
  });

  it("matches an independent SHA-256 of the canonical CBOR", () => {
    const value: CborValue = { b: 1, a: [true, null] };
    const digest = crypto.createHash("sha256").update(encodeCanonicalCbor(value)).digest();
    expect(decodeTypedId(deriveTypedId("view", value)).digest).toEqual(
      new Uint8Array(digest.subarray(0, 16)),
    );
  });
});

describe("typed ID codec: decoding rejects malformed input", () => {
  const good = encodeTypedId("workspace", Buffer.alloc(16, 7));
  const body = good.slice(3);

  const cases: [string, string, string][] = [
    ["empty", "", "MALFORMED"],
    ["no prefix", body, "UNKNOWN_PREFIX"],
    ["unknown prefix", `zz_${body}`, "UNKNOWN_PREFIX"],
    ["uppercase prefix", `WS_${body}`, "UNKNOWN_PREFIX"],
    ["uppercase body", `ws_${body.toUpperCase()}`, "MALFORMED"],
    ["too short", good.slice(0, -1), "MALFORMED"],
    ["too long", `${good}a`, "MALFORMED"],
    ["padding char", `${good.slice(0, -1)}=`, "MALFORMED"],
    ["alphabet violation 0", `ws_${body.slice(0, -1)}0`, "MALFORMED"],
    ["alphabet violation 1", `ws_1${body.slice(1)}`, "MALFORMED"],
    ["whitespace", ` ${good}`, "UNKNOWN_PREFIX"],
    ["trailing newline", `${good}\n`, "MALFORMED"],
    ["non-ascii lookalike", `ws_${body.slice(0, -1)}а`, "MALFORMED"],
    ["placeholder id from docs", "wi_current", "MALFORMED"],
  ];
  for (const [name, input, code] of cases) {
    it(`rejects ${name}`, () => {
      try {
        decodeTypedId(input);
        expect.unreachable("decode accepted malformed input");
      } catch (error) {
        expect(error).toBeInstanceOf(IdCodecError);
        expect((error as IdCodecError).code).toBe(code);
      }
    });
  }

  it("rejects non-canonical trailing bits (a distinct string for the same bytes)", () => {
    // 128 bits -> 26 chars = 130 bits; the last char carries 2 padding bits that must be zero.
    const last = body.at(-1)!;
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const tweaked = alphabet[(alphabet.indexOf(last) + 1) % 32]!;
    expect(() => decodeTypedId(`ws_${body.slice(0, -1)}${tweaked}`)).toThrow(IdCodecError);
  });

  it("rejects an ID of the wrong kind when a kind is expected", () => {
    expect(() => decodeTypedId(good, "view")).toThrow(IdCodecError);
    expect(decodeTypedId(good, "workspace").kind).toBe("workspace");
  });

  it("rejects digests that are not exactly 128 bits at encode time", () => {
    expect(() => encodeTypedId("workspace", Buffer.alloc(15))).toThrow(IdCodecError);
    expect(() => encodeTypedId("workspace", Buffer.alloc(17))).toThrow(IdCodecError);
  });

  it("never accepts two distinct strings for one digest (random mutation sweep)", () => {
    const next = prng(7);
    const seen = new Map<string, string>();
    for (let i = 0; i < 2000; i++) {
      const chars = Array.from(good);
      chars[3 + (next() % 26)] = "abcdefghijklmnopqrstuvwxyz234567"[next() % 32]!;
      const candidate = chars.join("");
      try {
        const hex = Buffer.from(decodeTypedId(candidate).digest).toString("hex");
        const prior = seen.get(hex);
        if (prior !== undefined) expect(prior).toBe(candidate);
        seen.set(hex, candidate);
        expect(encodeTypedId("workspace", Buffer.from(hex, "hex"))).toBe(candidate);
      } catch (error) {
        expect(error).toBeInstanceOf(IdCodecError);
      }
    }
  });
});

describe("typed ID codec: bounded fuzz of the decoder", () => {
  // Seed 20260101, 20000 runs: every input must throw IdCodecError or round-trip exactly.
  it("throws IdCodecError or round-trips byte-exactly for arbitrary strings", () => {
    const next = prng(20260101);
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const noise = `${alphabet}ABCXYZ0189=_-+/ \n\t\u0430\u00e9`;
    const prefixes = [...KINDS.map((k) => ID_KINDS[k].prefix), "zz_", ""];
    let accepted = 0;
    for (let i = 0; i < 20000; i++) {
      const prefix = prefixes[next() % prefixes.length] ?? "";
      const bodyLength = next() % 4 === 0 ? next() % 40 : 26;
      const pool = next() % 3 === 0 ? noise : alphabet;
      let body = "";
      for (let j = 0; j < bodyLength; j++) body += pool.charAt(next() % pool.length);
      const input = `${prefix}${body}`;
      try {
        const decoded = decodeTypedId(input);
        accepted++;
        expect(encodeTypedId(decoded.kind, decoded.digest)).toBe(input);
      } catch (error) {
        expect(error).toBeInstanceOf(IdCodecError);
      }
    }
    expect(accepted).toBeGreaterThan(0);
  });
});

describe("typed ID codec: kind table", () => {
  it("has unique prefixes ending in underscore", () => {
    const prefixes = KINDS.map((k) => ID_KINDS[k].prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const p of prefixes) expect(p).toMatch(/^[a-z]{2}_$/);
  });

  // Frozen by the G0 contract (SURFACE_graft-managed-workspace-store.md and
  // the slice-0 vectors): ws_/wi_/wv_/ts_/hb_/hs_/ca_/op_.
  it("maps each kind to exactly its frozen G0 prefix", () => {
    expect(Object.fromEntries(KINDS.map((k) => [k, ID_KINDS[k].prefix]))).toEqual({
      workspace: "ws_",
      incarnation: "wi_",
      view: "wv_",
      trackingScope: "ts_",
      historyBinding: "hb_",
      historyStore: "hs_",
      consentAuthority: "ca_",
      operationPlan: "op_",
    });
  });

  it("encodes every kind with its frozen prefix", () => {
    const digest = new Uint8Array(16);
    expect(encodeTypedId("historyBinding", digest).startsWith("hb_")).toBe(true);
    expect(encodeTypedId("operationPlan", digest).startsWith("op_")).toBe(true);
  });
});

describe("typed ID codec: non-string guard", () => {
  it.each([[undefined], [null], [42], [{}], [["ws_"]]])("rejects non-string %j as MALFORMED", (input) => {
    let caught: unknown;
    try {
      decodeTypedId(input as unknown as string);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IdCodecError);
    expect((caught as IdCodecError).code).toBe("MALFORMED");
  });
});
