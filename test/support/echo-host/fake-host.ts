import { PROTOCOL, validateRequest, type Frame } from "./frames.js";
import type { FaultPlan, HostIdentity, HostLimits, HostOptions, HostTransport } from "./transport.js";

export const FAKE_IDENTITY: HostIdentity = {
  binary: "graft-echo-host fake 0.0.0",
  echoPin: "fake-echo-pin",
  package: "graft-structural-history@fake",
};

/** Defaults from the schema's `x-limits`. */
const DEFAULT_LIMITS: HostLimits = {
  maxFrameBytes: 1_048_576,
  maxRequestsInFlight: 16,
  maxQueuedResponses: 64,
  maxResponseBytes: 4_194_304,
};

const KINDS: readonly string[] = ["hello", "status", "submit"];
const BASE_CONTEXT = "main";
const HEAD_BYTES = 512;
const NEWLINE = 0x0a;

type Stage = "admitted" | "committed" | "deferred" | "indeterminate";

interface OccurrenceRecord {
  readonly binding: string;
  stage: Stage;
}

interface HeldRequest {
  readonly requestId: number;
  readonly occurrenceId: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Recovers a request id from the first bytes of a line that cannot be decoded. */
function recoverRequestId(head: Uint8Array): number {
  const text = String.fromCharCode(...head);
  const match = /"requestId"\s*:\s*(\d{1,16})(?![\d.eE])/.exec(text);
  const value = match?.[1] === undefined ? 0 : Number(match[1]);
  return isRequestId(value) ? value : 0;
}

function hasUnsafeInteger(value: unknown): boolean {
  if (typeof value === "number") return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasUnsafeInteger);
  if (isRecord(value)) return Object.values(value).some(hasUnsafeInteger);
  return false;
}

function bindingKey(occurrence: Record<string, unknown>): string {
  const field = (name: string): unknown => occurrence[name] ?? null;
  return JSON.stringify([
    field("repository"),
    field("context"),
    field("operation"),
    field("basis"),
    field("inputDigest"),
  ]);
}

/**
 * A TypeScript fake of the native Echo host, protocol `graft-echo-host/1`.
 * Test infrastructure only: it is never authoritative and nothing under
 * `src/` may import it. It models the framing, envelope, limits, occurrence,
 * stage, compatibility, diagnostics and authorization behaviour; it has no
 * WAL, no process and no recovery.
 */
export class FakeHost implements HostTransport {
  /** Committed effects, one per occurrence; a resubmission adds none. */
  private effects = 0;

  private readonly limits: HostLimits;
  private readonly identity: HostIdentity;
  private readonly indexer: boolean;
  private readonly faults: FaultPlan;
  private readonly queue: Uint8Array[] = [];
  private readonly occurrences = new Map<string, OccurrenceRecord>();
  private readonly held: HeldRequest[] = [];
  private readonly inFlight = new Set<number>();
  private diagnostics = "";

  private pending: Uint8Array[] = [];
  private pendingLength = 0;
  private head: number[] = [];
  private overflow = false;

  constructor(options: HostOptions) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.identity = { ...FAKE_IDENTITY, ...options.identity };
    this.indexer = options.indexer ?? false;
    this.faults = options.faults ?? {};
  }

  write(bytes: Uint8Array): void {
    let start = 0;
    for (let at = 0; at < bytes.length; at += 1) {
      if (bytes[at] !== NEWLINE) continue;
      this.accumulate(bytes.subarray(start, at));
      this.finishLine();
      start = at + 1;
    }
    this.accumulate(bytes.subarray(start));
  }

  readLine(_timeoutMs: number): Promise<Uint8Array | null> {
    return Promise.resolve(this.queue.shift() ?? null);
  }

  effectCount(): number {
    return this.effects;
  }

  stderr(): string {
    return this.diagnostics;
  }

  release(): void {
    for (const held of this.held.splice(0)) {
      const record = this.occurrences.get(held.occurrenceId);
      if (record === undefined) continue;
      record.stage = "committed";
      this.effects += 1;
      this.inFlight.delete(held.requestId);
      this.emit({
        requestId: held.requestId,
        stage: "committed",
        final: true,
        occurrence: { id: held.occurrenceId },
        body: {},
      });
    }
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  private accumulate(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    if (this.head.length < HEAD_BYTES) {
      for (const byte of chunk.subarray(0, HEAD_BYTES - this.head.length)) this.head.push(byte);
    }
    this.pendingLength += chunk.length;
    if (this.pendingLength > this.limits.maxFrameBytes) {
      // Discard while reading: keep only the head needed to correlate the refusal.
      this.overflow = true;
      this.pending = [];
      return;
    }
    this.pending.push(chunk.slice());
  }

  private finishLine(): void {
    const head = Uint8Array.from(this.head);
    const overflow = this.overflow;
    const line = new Uint8Array(this.pendingLength);
    let at = 0;
    for (const part of this.pending) {
      line.set(part, at);
      at += part.length;
    }
    this.pending = [];
    this.pendingLength = 0;
    this.head = [];
    this.overflow = false;

    if (overflow) {
      this.refuse(recoverRequestId(head), "frame-too-large");
      return;
    }
    this.handleLine(line, head);
  }

  private handleLine(line: Uint8Array, head: Uint8Array): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(line));
    } catch {
      this.refuse(recoverRequestId(head), "malformed");
      return;
    }
    if (!isRecord(parsed)) {
      this.refuse(0, "malformed");
      return;
    }
    const id = isRequestId(parsed["requestId"]) ? parsed["requestId"] : 0;
    const protocol = parsed["protocol"];
    if (typeof protocol === "string" && protocol !== PROTOCOL && id !== 0) {
      this.refuse(id, "protocol-mismatch");
      return;
    }
    const kind = parsed["kind"];
    if (typeof kind === "string" && !KINDS.includes(kind) && id !== 0) {
      this.refuse(id, "unknown-kind");
      return;
    }
    if (!validateRequest(parsed) || hasUnsafeInteger(parsed["body"])) {
      this.refuse(id, "malformed");
      return;
    }
    this.dispatch(id, parsed);
  }

  private dispatch(id: number, request: Record<string, unknown>): void {
    if (this.inFlight.has(id)) {
      this.refuse(id, "duplicate-request");
      return;
    }
    if (this.queue.length >= this.limits.maxQueuedResponses) {
      this.refuse(id, "exhausted", "queuedResponses");
      return;
    }
    const occurrence = isRecord(request["occurrence"]) ? request["occurrence"] : {};
    switch (request["kind"]) {
      case "hello":
        this.emit({
          requestId: id,
          stage: "settled",
          final: true,
          body: { protocol: PROTOCOL, ...this.identity, limits: { ...this.limits } },
        });
        return;
      case "status":
        this.status(id, String(occurrence["id"]));
        return;
      case "submit":
        this.submit(id, occurrence);
        return;
      default:
        this.refuse(id, "unknown-kind");
    }
  }

  private status(id: number, occurrenceId: string): void {
    const record = this.occurrences.get(occurrenceId);
    if (record === undefined) {
      this.emit({ requestId: id, stage: "settled", final: true, occurrence: { id: occurrenceId }, body: { known: false } });
      return;
    }
    // A request that has not settled is reported as unknown, never as an effect.
    const stage = record.stage === "admitted" ? "indeterminate" : record.stage;
    this.emit({ requestId: id, stage, final: true, occurrence: { id: occurrenceId }, body: { known: true } });
  }

  private submit(id: number, occurrence: Record<string, unknown>): void {
    const occurrenceId = String(occurrence["id"]);
    const operation = String(occurrence["operation"]);
    const key = bindingKey(occurrence);
    const existing = this.occurrences.get(occurrenceId);
    if (existing !== undefined && existing.binding !== key) {
      this.refuse(id, "occurrence-conflict", undefined, occurrenceId);
      return;
    }
    if (existing !== undefined) {
      const stage = existing.stage === "admitted" ? "indeterminate" : existing.stage;
      this.emit({ requestId: id, stage, final: true, occurrence: { id: occurrenceId }, body: {} });
      return;
    }
    const context = String(occurrence["context"]);
    if (!this.indexer && context === BASE_CONTEXT) {
      this.refuse(id, "unauthorized", undefined, occurrenceId);
      return;
    }
    if (context !== BASE_CONTEXT) {
      this.refuse(id, "unsupported", undefined, occurrenceId);
      return;
    }
    if (this.inFlight.size >= this.limits.maxRequestsInFlight) {
      this.refuse(id, "exhausted", "requestsInFlight", occurrenceId);
      return;
    }
    const ref = { id: occurrenceId };
    this.emit({ requestId: id, stage: "received", final: false, occurrence: ref, body: {} });
    if (this.faults.oversizeResponse?.includes(operation) === true) {
      this.refuse(id, "exhausted", "responseBytes", occurrenceId);
      return;
    }
    this.occurrences.set(occurrenceId, { binding: key, stage: "admitted" });
    this.emit({ requestId: id, stage: "admitted", final: false, occurrence: ref, body: {} });
    const record = this.occurrences.get(occurrenceId);
    if (record === undefined) return;
    if (this.faults.held?.includes(operation) === true) {
      this.inFlight.add(id);
      this.held.push({ requestId: id, occurrenceId });
    } else if (this.faults.deferred?.includes(operation) === true) {
      record.stage = "deferred";
      this.emit({ requestId: id, stage: "deferred", final: true, occurrence: ref, reason: "deferred by fault plan", body: {} });
    } else if (this.faults.indeterminate?.includes(operation) === true) {
      record.stage = "indeterminate";
      this.emit({ requestId: id, stage: "indeterminate", final: true, occurrence: ref, body: {} });
    } else {
      record.stage = "committed";
      this.effects += 1;
      this.emit({ requestId: id, stage: "committed", final: true, occurrence: ref, body: {} });
    }
  }

  /** Refusals are typed outcomes: they are never dropped, even past the queue limit. */
  private refuse(requestId: number, code: string, resource?: string, occurrenceId?: string): void {
    // Diagnostics name the outcome only; never request content, paths or identifiers.
    this.diagnostics += `refused code=${code}\n`;
    this.emit({
      requestId,
      stage: "refused",
      final: true,
      code,
      ...(resource === undefined ? {} : { resource }),
      ...(occurrenceId === undefined ? {} : { occurrence: { id: occurrenceId } }),
      body: {},
    });
  }

  private emit(frame: Frame): void {
    const line = encoder.encode(`${JSON.stringify({ protocol: PROTOCOL, ...frame })}\n`);
    this.queue.push(line);
  }
}
