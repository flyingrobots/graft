import { describe, it, expect } from "vitest";
import { buildReceiptResult, MAX_RECEIPT_PAD_BYTES } from "../../../src/mcp/receipt.js";
import { MetricsSnapshot } from "../../../src/mcp/metrics.js";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { emptyBurdenByKind } from "../../../src/mcp/burden.js";

const codec = new CanonicalJsonCodec();

function emptyMetrics(): MetricsSnapshot {
  return new MetricsSnapshot({
    reads: 0,
    outlines: 0,
    refusals: 0,
    cacheHits: 0,
    bytesReturned: 0,
    bytesAvoided: 0,
    burdenByKind: emptyBurdenByKind(),
  });
}

describe("buildReceiptResult (unit)", () => {
  it("produces a frozen receipt", () => {
    const { receipt } = buildReceiptResult("safe_read", {}, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 10,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
    });
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.burden)).toBe(true);
    expect(Object.isFrozen(receipt.cumulative)).toBe(true);
  });

  it("extracts projection from data safely", () => {
    const { receipt } = buildReceiptResult("graft_diff", { projection: "diff", reason: "FULL" }, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 5,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
    });
    expect(receipt.projection).toBe("diff");
    expect(receipt.reason).toBe("FULL");
  });

  it("defaults projection and reason when absent", () => {
    const { receipt } = buildReceiptResult("stats", {}, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 1,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
    });
    expect(receipt.projection).toBe("none");
    expect(receipt.reason).toBe("none");
  });

  it("handles non-string projection gracefully", () => {
    const { receipt } = buildReceiptResult("stats", { projection: 42 }, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 1,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
    });
    expect(receipt.projection).toBe("none");
  });

  it("extracts fileBytes from data.actual.bytes", () => {
    const { receipt } = buildReceiptResult("safe_read", { actual: { bytes: 1234, lines: 50 } }, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 5,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
    });
    expect(receipt.fileBytes).toBe(1234);
  });

  it("sets fileBytes to null when actual is absent", () => {
    const { receipt } = buildReceiptResult("stats", {}, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 1,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
    });
    expect(receipt.fileBytes).toBeNull();
  });

  it("attaches budget when provided", () => {
    const budget = { total: 100000, consumed: 5000, remaining: 95000, fraction: 0.05 };
    const { receipt } = buildReceiptResult("safe_read", {}, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 1,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
      budget,
    });
    expect(receipt.budget).toEqual(budget);
  });

  it("stabilizes returnedBytes to match textBytes", () => {
    const { receipt, textBytes } = buildReceiptResult("safe_read", {}, {
      sessionId: "s1",
      traceId: "t1",
      seq: 1,
      latencyMs: 1,
      metrics: emptyMetrics(),
      tripwires: [],
      codec,
    });
    expect(receipt.returnedBytes).toBe(textBytes);
  });

  it("classifies burden kind correctly", () => {
    const { receipt: readReceipt } = buildReceiptResult("safe_read", {}, {
      sessionId: "s1", traceId: "t1", seq: 1, latencyMs: 1,
      metrics: emptyMetrics(), tripwires: [], codec,
    });
    expect(readReceipt.burden.kind).toBe("read");
    expect(readReceipt.burden.nonRead).toBe(false);

    const { receipt: shellReceipt } = buildReceiptResult("run_capture", {}, {
      sessionId: "s1", traceId: "t1", seq: 1, latencyMs: 1,
      metrics: emptyMetrics(), tripwires: [], codec,
    });
    expect(shellReceipt.burden.kind).toBe("shell");
    expect(shellReceipt.burden.nonRead).toBe(true);
  });

  describe("returnedBytes is the UTF-8 byte length of the response text", () => {
    function build(payload: string, fileBytes: number) {
      return buildReceiptResult("safe_read", { payload, actual: { bytes: fileBytes } }, {
        sessionId: "s1",
        traceId: "t1",
        seq: 1,
        latencyMs: 1,
        metrics: emptyMetrics(),
        tripwires: [],
        codec,
      });
    }

    function expectExact(payload: string, fileBytes: number): void {
      const { result, receipt, textBytes } = build(payload, fileBytes);
      const first = result.content[0]!;
      if (first.type !== "text") throw new Error("expected text content");
      const text = first.text;
      const bytes = Buffer.byteLength(text, "utf8");
      expect(receipt.returnedBytes).toBe(bytes);
      expect(textBytes).toBe(bytes);
      expect(receipt.cumulative.bytesReturned).toBe(bytes);
      const decoded = JSON.parse(text) as { _receipt: { returnedBytes: number } };
      expect(decoded._receipt.returnedBytes).toBe(bytes);
    }

    it("holds for ASCII payloads across the 3, 4 and 5 digit size boundaries", () => {
      for (let n = 0; n < 9000; n += 1) {
        if (n > 40 && n < 800 && n % 7 !== 0) continue;
        expectExact("a".repeat(n), 5000);
      }
    });

    it("holds for multi-byte UTF-8 payloads, counting bytes not characters", () => {
      for (let n = 300; n < 420; n++) {
        const payload = "é€".repeat(n) + "😀";
        expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(payload.length);
        expectExact(payload, 777);
      }
    });

    it("holds when fileBytes is absent from the ratio", () => {
      for (let n = 900; n < 1300; n++) expectExact("é".repeat(n), 0);
    });
  });

  describe("size stabilization without a fixed point", () => {
    /** Codec whose encoded length is lengthFor(returnedBytes), as valid JSON. */
    function lengthCodec(lengthFor: (returnedBytes: number) => number) {
      return {
        encode(value: unknown): string {
          const rb = (value as { _receipt: { returnedBytes: number } })._receipt.returnedBytes;
          const base = JSON.stringify({ r: rb, p: "" });
          const len = Math.max(base.length, lengthFor(rb));
          return JSON.stringify({ r: rb, p: "x".repeat(len - base.length) });
        },
        decode(data: string): unknown {
          return JSON.parse(data);
        },
      };
    }

    function buildWith(c: ReturnType<typeof lengthCodec>) {
      return buildReceiptResult("safe_read", {}, {
        sessionId: "s1",
        traceId: "t1",
        seq: 1,
        latencyMs: 1,
        metrics: emptyMetrics(),
        tripwires: [],
        codec: c,
      });
    }

    it("pads to an exact size when the size feedback oscillates", () => {
      const K = 400;
      // f(K) = K - 1 and f(n) = K otherwise: no n satisfies f(n) = n.
      const { result, receipt, textBytes } = buildWith(lengthCodec((n) => (n === K ? K - 1 : K)));
      const first = result.content[0]!;
      if (first.type !== "text") throw new Error("expected text content");
      expect(receipt.returnedBytes).toBe(K);
      expect(Buffer.byteLength(first.text, "utf8")).toBe(K);
      expect(textBytes).toBe(K);
      expect(first.text.endsWith(" ")).toBe(true);
      expect(JSON.parse(first.text)).toMatchObject({ r: K });
    });

    it("keeps padding within the explicit bound", () => {
      const K = 400;
      const need = MAX_RECEIPT_PAD_BYTES;
      const { result } = buildWith(lengthCodec((n) => (n === K ? K - need : K)));
      const first = result.content[0]!;
      if (first.type !== "text") throw new Error("expected text content");
      expect(first.text.length - first.text.trimEnd().length).toBeLessThanOrEqual(MAX_RECEIPT_PAD_BYTES);
      expect(Buffer.byteLength(first.text, "utf8")).toBe(K);
    });

    it("throws when only an over-bound pad could make the size exact", () => {
      expect(() => buildWith(lengthCodec((n) => (n < 500 ? 500 : n - MAX_RECEIPT_PAD_BYTES - 1)))).toThrow(/stabilize/);
    });

    it("throws when no size is self-consistent", () => {
      expect(() => buildWith(lengthCodec((n) => n + 1))).toThrow(/stabilize/);
    });
  });
});
