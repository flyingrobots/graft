import { afterEach, describe, expect, it } from "vitest";
import {
  BASE_BINDING,
  DIGEST_A,
  PROTOCOL,
  drain,
  encodeLine,
  hello,
  helloMismatches,
  nextFrame,
  status,
  submit,
  textLine,
  untilFinal,
  type Frame,
  type OccurrenceBinding,
} from "./frames.js";
import type { HostOptions, HostTransport, HostUnderTest } from "./transport.js";

const encoder = new TextEncoder();

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Deterministic generator so a failing property case is reproducible. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function expectRefusal(frame: Frame, code: string, requestId: number): void {
  expect(frame["stage"]).toBe("refused");
  expect(frame["final"]).toBe(true);
  expect(frame["code"]).toBe(code);
  expect(frame["requestId"]).toBe(requestId);
}

/**
 * The shared graft-echo-host/1 conformance suite (B1' packet, Table 5).
 * One suite, parameterized by the host behind the transport. Groups the fake
 * cannot model honestly are registered for every host but skipped for a
 * fake, so a skip is visible in the run and never counted as a pass.
 */
export function runHostConformance(host: HostUnderTest): void {
  const open: HostTransport[] = [];
  const start = async (options: HostOptions = {}): Promise<HostTransport> => {
    const transport = await host.create(options);
    open.push(transport);
    return transport;
  };
  const injected = host.capabilities.injectOutcomes;
  const realOnly = (name: string, why: string): void => {
    if (host.kind === "real" && host.realOnlyPending === true) {
      it.todo(`[real-only] ${name} (pending ${why})`);
      return;
    }
    it.skipIf(host.kind === "fake")(`[real-only] ${name}`, () => {
      throw new Error(`not implemented until ${why}`);
    });
  };

  afterEach(async () => {
    await Promise.all(open.splice(0).map((t) => t.close()));
  });

  describe(`${host.name}: fault injection`, () => {
    // Table 5 runs the injected cases against both hosts, so a real host must
    // supply injection (for example a test build hook). A skip is not a pass.
    it.skipIf(host.kind === "fake")("a real host supplies fault injection", () => {
      expect(injected).toBe(true);
    });

    it.skipIf(!injected)("honours a claimed fault plan: a held operation stays unsettled until released, with no effect", async () => {
      const t = await start({ indexer: true, faults: { held: ["slow"] } });
      t.write(encodeLine(submit(1, { ...BASE_BINDING, operation: "slow" })));
      const before = await drain(t, 200);
      expect(before.some((f) => f["final"] === true)).toBe(false);
      expect(t.effectCount()).toBe(0);
      t.release();
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed", requestId: 1 });
      expect(t.effectCount()).toBe(1);
    });
  });

  describe(`${host.name}: framing`, () => {
    it("answers a hello with the host identity and declared limits", async () => {
      const t = await start();
      t.write(encodeLine(hello(1)));
      const [frame] = await untilFinal(t);
      expect(frame).toMatchObject({ requestId: 1, stage: "settled", final: true });
      expect(frame?.["body"]).toMatchObject({ protocol: PROTOCOL, ...host.expected });
    });

    it("waits for the newline and reassembles a line split across writes, even inside a UTF-8 sequence", async () => {
      const t = await start();
      const line = encodeLine({ ...hello(3), body: { client: "grüft" } });
      const cut = line.indexOf(0xc3) + 1;
      t.write(line.subarray(0, cut));
      expect(await drain(t)).toEqual([]);
      t.write(line.subarray(cut));
      const [frame] = await untilFinal(t);
      expect(frame).toMatchObject({ requestId: 3, stage: "settled" });
    });

    it("answers two lines delivered in one write, in order", async () => {
      const t = await start();
      t.write(concat([encodeLine(hello(1)), encodeLine(hello(2))]));
      const frames = await drain(t);
      expect(frames.map((f) => f["requestId"])).toEqual([1, 2]);
    });

    it("refuses an oversized line as frame-too-large, recovering the request id from its head, and keeps going", async () => {
      const t = await start({ limits: { maxFrameBytes: 1024 } });
      const head = `{"protocol":"${PROTOCOL}","requestId":7,"kind":"hello","body":{"client":"`;
      const oversized = `${head}${"x".repeat(5000)}"}}`;
      // Delivered in pieces so the host must discard while it reads.
      const bytes = encoder.encode(oversized);
      t.write(bytes.subarray(0, 2000));
      t.write(bytes.subarray(2000));
      expect(await drain(t)).toEqual([]);
      t.write(encoder.encode("\n"));
      const [refusal, ...rest] = await drain(t);
      expectRefusal(refusal ?? {}, "frame-too-large", 7);
      expect(rest).toEqual([]);
      t.write(encodeLine(hello(8)));
      expect((await untilFinal(t))[0]).toMatchObject({ requestId: 8, stage: "settled" });
    });

    it("uses request id 0 when the oversized line carries no readable id in its first 512 bytes", async () => {
      const t = await start({ limits: { maxFrameBytes: 1024 } });
      t.write(textLine(`{"pad":"${"x".repeat(900)}","requestId":9,"more":"${"y".repeat(900)}"}`));
      expectRefusal(await nextFrame(t), "frame-too-large", 0);
    });

    it("accepts a line of exactly maxFrameBytes and refuses one byte more", async () => {
      const t = await start({ limits: { maxFrameBytes: 1024 }, indexer: true });
      const sized = (total: number): Uint8Array => {
        const probe = JSON.stringify(submit(2, BASE_BINDING, { pad: "" }));
        const pad = "p".repeat(total - encoder.encode(probe).length);
        const line = JSON.stringify(submit(2, BASE_BINDING, { pad }));
        expect(encoder.encode(line).length).toBe(total);
        return textLine(line);
      };
      t.write(sized(1024));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed", requestId: 2 });
      t.write(sized(1025));
      expectRefusal(await nextFrame(t), "frame-too-large", 2);
    });

    it("refuses invalid UTF-8 as malformed and recovers the id when it is readable", async () => {
      const t = await start();
      t.write(concat([encoder.encode('{"requestId":4,"kind":"hello","body":{"client":"'), Uint8Array.of(0xff, 0xfe), encoder.encode('"}}\n')]));
      expectRefusal(await nextFrame(t), "malformed", 4);
      t.write(concat([Uint8Array.of(0xc3, 0x28), encoder.encode("\n")]));
      expectRefusal(await nextFrame(t), "malformed", 0);
    });

    it("refuses non-object JSON and non-JSON as malformed with id 0, and the connection stays usable", async () => {
      const t = await start();
      for (const text of ["[]", "42", '"text"', "null", "true", "{not json", ""]) {
        t.write(textLine(text));
        expectRefusal(await nextFrame(t), "malformed", 0);
      }
      t.write(encodeLine(hello(1)));
      expect((await untilFinal(t))[0]).toMatchObject({ requestId: 1, stage: "settled" });
    });

    it("answers every line of arbitrary bytes with exactly one valid frame, however the stream is chunked", async () => {
      const random = lcg(0x5eed);
      for (let round = 0; round < 40; round += 1) {
        const lines: Uint8Array[] = [];
        for (let i = 0; i < 6; i += 1) {
          if (random() < 0.3) {
            lines.push(encodeLine(hello(i + 1)));
            continue;
          }
          const length = Math.floor(random() * 200);
          const body = Uint8Array.from({ length }, () => {
            const byte = Math.floor(random() * 256);
            return byte === 0x0a ? 0x20 : byte;
          });
          lines.push(concat([body, Uint8Array.of(0x0a)]));
        }
        const stream = concat(lines);

        const whole = await start();
        whole.write(stream);
        const expected = await drain(whole);
        expect(expected, `round ${String(round)}`).toHaveLength(lines.length);

        const chunked = await start();
        for (let at = 0; at < stream.length; ) {
          const step = 1 + Math.floor(random() * 17);
          chunked.write(stream.subarray(at, at + step));
          at += step;
        }
        expect(await drain(chunked), `round ${String(round)}`).toEqual(expected);
      }
    });
  });

  describe(`${host.name}: envelope`, () => {
    it("refuses a different protocol version as protocol-mismatch and never negotiates", async () => {
      const t = await start();
      t.write(encodeLine({ ...hello(5), protocol: "graft-echo-host/2" }));
      const frames = await untilFinal(t);
      expect(frames).toHaveLength(1);
      expectRefusal(frames[0] ?? {}, "protocol-mismatch", 5);
    });

    it("refuses an unknown kind as unknown-kind", async () => {
      const t = await start();
      t.write(encodeLine({ ...hello(6), kind: "frobnicate" }));
      expectRefusal(await nextFrame(t), "unknown-kind", 6);
    });

    it("refuses unknown envelope and body fields, and a hello that carries an occurrence", async () => {
      const t = await start();
      const bad: Frame[] = [
        { ...hello(1), extra: 1 },
        { ...hello(2), body: { client: "graft", x: 1 } },
        { ...hello(3), occurrence: { id: "o" } },
        { ...submit(4, BASE_BINDING), stage: "received" },
        { ...status(5, "occ-1"), body: { x: 1 } },
      ];
      for (const frame of bad) {
        t.write(encodeLine(frame));
        expectRefusal(await nextFrame(t), "malformed", frame["requestId"] as number);
      }
    });

    it("refuses a client request id of 0 and a request id beyond 2^53-1 sent as a number", async () => {
      const t = await start();
      t.write(encodeLine({ ...hello(1), requestId: 0 }));
      expectRefusal(await nextFrame(t), "malformed", 0);
      t.write(textLine(`{"protocol":"${PROTOCOL}","requestId":9007199254740993,"kind":"hello","body":{"client":"graft"}}`));
      expectRefusal(await nextFrame(t), "malformed", 0);
      t.write(textLine(`{"protocol":"${PROTOCOL}","requestId":"7","kind":"hello","body":{"client":"graft"}}`));
      expectRefusal(await nextFrame(t), "malformed", 0);
    });

    it("refuses an integer beyond 2^53-1 in a body unless it is carried as a decimal string", async () => {
      const t = await start({ indexer: true });
      t.write(textLine(JSON.stringify(submit(2, BASE_BINDING)).replace('"input":{}', '"input":{"n":9007199254740993}')));
      expectRefusal(await nextFrame(t), "malformed", 2);
      t.write(encodeLine(submit(3, BASE_BINDING, { n: "9007199254740993", bytes: "00ff" })));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed", requestId: 3 });
    });

    it("refuses digests that are not lowercase hex", async () => {
      const t = await start({ indexer: true });
      for (const inputDigest of [DIGEST_A.toUpperCase(), "abc", "g".repeat(64)]) {
        t.write(encodeLine(submit(2, { ...BASE_BINDING, inputDigest })));
        expectRefusal(await nextFrame(t), "malformed", 2);
      }
    });
  });

  describe(`${host.name}: limits`, () => {
    it("declares limits in hello that match what it enforces", async () => {
      const t = await start({ limits: { maxFrameBytes: 2048, maxRequestsInFlight: 3, maxQueuedResponses: 5, maxResponseBytes: 4096 } });
      t.write(encodeLine(hello(1)));
      const [frame] = await untilFinal(t);
      expect((frame?.["body"] as Frame)["limits"]).toEqual({
        maxFrameBytes: 2048,
        maxRequestsInFlight: 3,
        maxQueuedResponses: 5,
        maxResponseBytes: 4096,
      });
    });

    it("refuses with exhausted naming queuedResponses when responses pile up unread, and drops no frame", async () => {
      const t = await start({ limits: { maxQueuedResponses: 2 } });
      for (const id of [1, 2, 3]) t.write(encodeLine(hello(id)));
      const frames = await drain(t);
      expect(frames).toHaveLength(3);
      expect(frames.slice(0, 2).map((f) => f["stage"])).toEqual(["settled", "settled"]);
      expectRefusal(frames[2] ?? {}, "exhausted", 3);
      expect(frames[2]?.["resource"]).toBe("queuedResponses");
      t.write(encodeLine(hello(4)));
      expect((await untilFinal(t))[0]).toMatchObject({ requestId: 4, stage: "settled" });
    });

    it.skipIf(!injected)("refuses with exhausted naming requestsInFlight beyond the in-flight limit", async () => {
      const t = await start({ indexer: true, limits: { maxRequestsInFlight: 2 }, faults: { held: ["slow"] } });
      const slow = (id: number, name: string) => submit(id, { ...BASE_BINDING, id: name, operation: "slow" });
      t.write(encodeLine(slow(1, "o1")));
      t.write(encodeLine(slow(2, "o2")));
      expect((await drain(t)).map((f) => f["stage"])).toEqual(["received", "admitted", "received", "admitted"]);
      t.write(encodeLine(slow(3, "o3")));
      const [refusal] = await drain(t);
      expectRefusal(refusal ?? {}, "exhausted", 3);
      expect(refusal?.["resource"]).toBe("requestsInFlight");
      t.release();
      const finals = (await drain(t)).filter((f) => f["final"] === true);
      expect(finals.map((f) => f["requestId"]).sort()).toEqual([1, 2]);
    });

    it.skipIf(!injected)("refuses with exhausted naming responseBytes when a response exceeds the limit", async () => {
      const t = await start({ indexer: true, limits: { maxResponseBytes: 1024 }, faults: { oversizeResponse: ["big"] } });
      t.write(encodeLine(submit(2, { ...BASE_BINDING, operation: "big" })));
      const frames = await drain(t);
      const refusal = frames.at(-1) ?? {};
      expectRefusal(refusal, "exhausted", 2);
      expect(refusal["resource"]).toBe("responseBytes");
    });
  });

  describe(`${host.name}: occurrence`, () => {
    it("refuses reuse of an occurrence identity with any different binding, leaving the original intact", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(1, BASE_BINDING)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed" });
      const variants: OccurrenceBinding[] = [
        { ...BASE_BINDING, repository: "repo-2" },
        { ...BASE_BINDING, context: "other" },
        { ...BASE_BINDING, operation: "reindex" },
        { ...BASE_BINDING, basis: "c".repeat(64) },
        { id: BASE_BINDING.id, repository: BASE_BINDING.repository, context: BASE_BINDING.context, operation: BASE_BINDING.operation, inputDigest: BASE_BINDING.inputDigest },
        { ...BASE_BINDING, inputDigest: "d".repeat(64) },
      ];
      let id = 10;
      for (const variant of variants) {
        id += 1;
        t.write(encodeLine(submit(id, variant)));
        const frames = await untilFinal(t);
        expectRefusal(frames.at(-1) ?? {}, "occurrence-conflict", id);
      }
      t.write(encodeLine(status(99, BASE_BINDING.id)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed", occurrence: { id: BASE_BINDING.id } });
    });

    it("refuses every seeded permutation of a binding that differs in any field, and accepts the identical one, adding one effect", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(1, BASE_BINDING)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed" });
      const next = lcg(0x6c0ffee);
      const pool = {
        repository: ["repo-1", "repo-2", "repo-3"],
        context: ["main", "other", "third"],
        operation: [BASE_BINDING.operation, "reindex", "prune"],
        basis: [BASE_BINDING.basis, undefined, "b".repeat(64)],
        inputDigest: [BASE_BINDING.inputDigest, "d".repeat(64), "e".repeat(64)],
      } as const;
      const pick = <T,>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T;
      let id = 1;
      // Every single-field change, then seeded draws that change several fields at once.
      const single: OccurrenceBinding[] = [
        { ...BASE_BINDING, repository: "repo-2" },
        { ...BASE_BINDING, context: "other" },
        { ...BASE_BINDING, operation: "reindex" },
        { ...BASE_BINDING, basis: "b".repeat(64) },
        { ...BASE_BINDING, inputDigest: "d".repeat(64) },
      ];
      for (const candidate of single) {
        id += 1;
        t.write(encodeLine(submit(id, candidate)));
        expectRefusal((await untilFinal(t)).at(-1) ?? {}, "occurrence-conflict", id);
      }
      for (let n = 0; n < 60; n += 1) {
        const drawn: OccurrenceBinding = {
          id: BASE_BINDING.id,
          repository: pick(pool.repository),
          context: pick(pool.context),
          operation: pick(pool.operation),
          inputDigest: pick(pool.inputDigest),
          ...(() => { const basis = pick(pool.basis); return basis === undefined ? {} : { basis }; })(),
        };
        // Every seventh draw is the identical binding, so acceptance is exercised as often as refusal.
        const candidate = n % 7 === 0 ? { ...BASE_BINDING } : drawn;
        const same = (Object.keys(BASE_BINDING) as (keyof OccurrenceBinding)[]).every((key) => candidate[key] === BASE_BINDING[key]) && candidate.basis !== undefined;
        id += 1;
        t.write(encodeLine(submit(id, candidate)));
        const last = (await untilFinal(t)).at(-1) ?? {};
        if (same) expect(last).toMatchObject({ stage: "committed", requestId: id });
        else expectRefusal(last, "occurrence-conflict", id);
      }
      expect(t.effectCount()).toBe(1);
    });

    it("accepts a resubmission with the identical binding under a new request id and reports the same outcome", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(1, BASE_BINDING)));
      await untilFinal(t);
      t.write(encodeLine(submit(2, BASE_BINDING)));
      const frames = await untilFinal(t);
      expect(frames.at(-1)).toMatchObject({ stage: "committed", requestId: 2, occurrence: { id: BASE_BINDING.id } });
      expect(t.effectCount()).toBe(1);
    });

    it("reports the latest stage of a known occurrence and distinguishes an unknown one", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(1, BASE_BINDING)));
      await untilFinal(t);
      t.write(encodeLine(status(2, BASE_BINDING.id)));
      const known = (await untilFinal(t)).at(-1);
      expect(known).toMatchObject({ requestId: 2, stage: "committed", final: true });
      expect(known?.["body"]).toMatchObject({ known: true });
      t.write(encodeLine(status(3, "never-seen")));
      const unknown = (await untilFinal(t)).at(-1);
      expect(unknown).toMatchObject({ requestId: 3, stage: "settled", final: true });
      expect(unknown?.["body"]).toMatchObject({ known: false });
    });

    it.skipIf(!injected)("reports an occurrence that has not settled as indeterminate, never as committed", async () => {
      const t = await start({ indexer: true, faults: { held: ["slow"] } });
      t.write(encodeLine(submit(1, { ...BASE_BINDING, operation: "slow" })));
      await drain(t);
      t.write(encodeLine(status(2, BASE_BINDING.id)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ requestId: 2, stage: "indeterminate", final: true });
    });

    it.skipIf(!injected)("refuses a request id that is already in flight without disturbing the original, and allows reuse after its terminal frame", async () => {
      const t = await start({ indexer: true, faults: { held: ["slow"] } });
      t.write(encodeLine(submit(5, { ...BASE_BINDING, operation: "slow" })));
      await drain(t);
      t.write(encodeLine(hello(5)));
      expectRefusal(await nextFrame(t), "duplicate-request", 5);
      t.release();
      expect(await drain(t)).toMatchObject([{ requestId: 5, stage: "committed", final: true }]);
      t.write(encodeLine(hello(5)));
      expect((await untilFinal(t))[0]).toMatchObject({ requestId: 5, stage: "settled" });
    });
  });

  describe(`${host.name}: stages`, () => {
    it("reports received, admitted and committed as three distinct frames of one submit, only the last final", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(2, BASE_BINDING)));
      const frames = await untilFinal(t);
      expect(frames.map((f) => [f["stage"], f["final"]])).toEqual([
        ["received", false],
        ["admitted", false],
        ["committed", true],
      ]);
      expect(frames.every((f) => f["requestId"] === 2)).toBe(true);
    });

    it("sends no frame for a request after its terminal frame", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(2, BASE_BINDING)));
      await untilFinal(t);
      expect(await drain(t)).toEqual([]);
    });

    it.skipIf(!injected)("reaches every stage the protocol uses in B1' and never published", async () => {
      const t = await start({ indexer: true, faults: { deferred: ["defer"], indeterminate: ["lost"] } });
      const seen = new Set<unknown>();
      const collect = async (frame: Frame) => {
        t.write(encodeLine(frame));
        for (const f of await untilFinal(t)) seen.add(f["stage"]);
      };
      await collect(hello(1));
      await collect(submit(2, BASE_BINDING));
      await collect({ ...hello(3), kind: "frobnicate" });
      await collect(submit(4, { ...BASE_BINDING, id: "occ-d", operation: "defer" }));
      await collect(submit(5, { ...BASE_BINDING, id: "occ-l", operation: "lost" }));
      expect([...seen].sort()).toEqual(["admitted", "committed", "deferred", "indeterminate", "received", "refused", "settled"]);
    });

    it.skipIf(!injected)("ends a deferred operation with a reason and an indeterminate one without guessing", async () => {
      const t = await start({ indexer: true, faults: { deferred: ["defer"], indeterminate: ["lost"] } });
      t.write(encodeLine(submit(1, { ...BASE_BINDING, id: "occ-d", operation: "defer" })));
      const deferred = (await untilFinal(t)).at(-1);
      expect(deferred).toMatchObject({ stage: "deferred", final: true });
      expect(typeof deferred?.["reason"]).toBe("string");
      t.write(encodeLine(submit(2, { ...BASE_BINDING, id: "occ-l", operation: "lost" })));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "indeterminate", final: true });
      t.write(encodeLine(status(3, "occ-l")));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "indeterminate", final: true });
    });
  });

  describe(`${host.name}: compatibility`, () => {
    const expected = { protocol: PROTOCOL, ...host.expected };

    it("accepts a host whose hello matches the release", async () => {
      const t = await start();
      t.write(encodeLine(hello(1)));
      const [frame] = await untilFinal(t);
      expect(helloMismatches(expected, frame?.["body"] as Frame)).toEqual([]);
    });

    for (const field of ["binary", "echoPin", "package"] as const) {
      it(`fails closed when the host reports a different ${field}`, async () => {
        const t = await start({ identity: { [field]: `${host.expected[field]}-other` } });
        t.write(encodeLine(hello(1)));
        const [frame] = await untilFinal(t);
        expect(helloMismatches(expected, frame?.["body"] as Frame)).toEqual([field]);
      });
    }

    it("treats a differing protocol in the hello body as a mismatch", () => {
      expect(helloMismatches(expected, { ...expected, protocol: "graft-echo-host/2" })).toEqual(["protocol"]);
    });
  });

  describe(`${host.name}: diagnostics`, () => {
    it("writes no request content, paths or identifiers to stderr, and only frames to stdout", async () => {
      const t = await start({ indexer: true });
      const secret = "SECRET-CONTENT-7f3a";
      const excluded = "/Users/someone/private/repo";
      const occurrenceId = "occ-leak-91c2";
      const context = "ctx-leak-5d1e";
      const requestId = 4217;
      t.write(encodeLine(submit(requestId, { ...BASE_BINDING, id: occurrenceId, repository: excluded }, { content: secret })));
      t.write(encodeLine(submit(requestId + 1, { ...BASE_BINDING, id: `${occurrenceId}-b`, context })));
      t.write(textLine(`{"requestId":2,"leak":"${secret}${excluded}"`));
      t.write(encodeLine({ ...hello(3), kind: secret }));
      const frames = await drain(t);
      expect(frames.length).toBeGreaterThanOrEqual(4);
      const diagnostics = t.stderr();
      const excludedText = [secret, excluded, "someone", "private", occurrenceId, context, String(requestId), String(requestId + 1), BASE_BINDING.operation];
      for (const text of excludedText) {
        expect(diagnostics).not.toContain(text);
      }
    });
  });

  describe(`${host.name}: authorization`, () => {
    it("refuses a base-worldline mutation from a session that is not the indexer", async () => {
      const t = await start();
      t.write(encodeLine(submit(2, BASE_BINDING)));
      const frames = await untilFinal(t);
      expectRefusal(frames.at(-1) ?? {}, "unauthorized", 2);
      expect(frames.map((f) => f["stage"])).not.toContain("committed");
    });

    it("ignores an indexer role supplied by the client, in the input or the envelope", async () => {
      const t = await start();
      t.write(encodeLine(submit(2, BASE_BINDING, { role: "indexer", indexer: true })));
      expectRefusal((await untilFinal(t)).at(-1) ?? {}, "unauthorized", 2);
      t.write(encodeLine({ ...submit(3, { ...BASE_BINDING, id: "occ-2" }), role: "indexer" }));
      expectRefusal(await nextFrame(t), "malformed", 3);
      t.write(encodeLine({ ...submit(4, { ...BASE_BINDING, id: "occ-3" }), body: { input: {}, role: "indexer" } }));
      expectRefusal(await nextFrame(t), "malformed", 4);
    });

    it("lets the indexer session mutate the base worldline", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(2, BASE_BINDING)));
      expect((await untilFinal(t)).at(-1)).toMatchObject({ stage: "committed" });
    });

    it("refuses divergent-context allocation as unsupported", async () => {
      const t = await start({ indexer: true });
      t.write(encodeLine(submit(2, { ...BASE_BINDING, context: "divergent-1" })));
      expectRefusal((await untilFinal(t)).at(-1) ?? {}, "unsupported", 2);
    });
  });

  describe(`${host.name}: real-only groups`, () => {
    realOnly("crash recovery: kill before admission recovers or reports indeterminate", "T7");
    realOnly("crash recovery: kill after admission recovers or reports indeterminate", "T7");
    realOnly("crash recovery: kill after commit before the response recovers the committed outcome", "T7");
    realOnly("ownership: concurrent start of two hosts for one repository", "T10");
    realOnly("ownership: alias path and linked worktree share one owner", "T10");
    realOnly("ownership: stale lease after host death", "T10");
    realOnly("ownership: daemon death and restart, and upgrade handover", "T10");
    realOnly("corruption: a corrupt WAL fails closed and never initializes empty history", "T7");
    realOnly("corruption: a corrupt manifest or package fails closed", "T7");
  });
}
