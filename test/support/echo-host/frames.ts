import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { HostIdentity, HostTransport } from "./transport.js";

export const PROTOCOL = "graft-echo-host/1";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export const SCHEMA = JSON.parse(
  fs.readFileSync(path.join(root, "schemas/graft-echo-host.v1.schema.json"), "utf8"),
) as Record<string, unknown>;

const ajv = new Ajv2020({ strict: true, allErrors: false });
ajv.addKeyword("x-limits");
export const validateFrame = ajv.compile(SCHEMA);
/** Validates a client request only; the root schema also admits responses. */
const requestValidator = ajv.getSchema(`${String(SCHEMA["$id"])}#/$defs/request`);
if (requestValidator === undefined) throw new Error("schema has no #/$defs/request");
export const validateRequest: (frame: unknown) => boolean = (frame) => requestValidator(frame) === true;

export type Frame = Record<string, unknown>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeLine(value: unknown): Uint8Array {
  return encoder.encode(`${JSON.stringify(value)}\n`);
}

export function textLine(text: string): Uint8Array {
  return encoder.encode(`${text}\n`);
}

export function parseFrame(line: Uint8Array): Frame {
  const value: unknown = JSON.parse(decoder.decode(line));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("host wrote a stdout line that is not a JSON object");
  }
  return value as Frame;
}

/** Next frame, failing loudly when the host stays silent. */
export async function nextFrame(host: HostTransport, timeoutMs = 2000): Promise<Frame> {
  const line = await host.readLine(timeoutMs);
  if (line === null) throw new Error("expected a response frame, got none");
  return checked(parseFrame(line));
}

/** Frames for one request, up to and including its terminal frame. */
export async function untilFinal(host: HostTransport, timeoutMs = 2000): Promise<Frame[]> {
  const frames: Frame[] = [];
  for (;;) {
    const frame = await nextFrame(host, timeoutMs);
    frames.push(frame);
    if (frame["final"] === true) return frames;
  }
}

export async function drain(host: HostTransport, timeoutMs = 20): Promise<Frame[]> {
  const frames: Frame[] = [];
  for (;;) {
    const line = await host.readLine(timeoutMs);
    if (line === null) return frames;
    frames.push(checked(parseFrame(line)));
  }
}

/** Stdout carries only frames the T1 schema accepts. */
export function checked(frame: Frame): Frame {
  if (!validateFrame(frame)) {
    throw new Error(`host wrote a frame the schema rejects: ${JSON.stringify(frame)}`);
  }
  return frame;
}

export function hello(requestId: number): Frame {
  return { protocol: PROTOCOL, requestId, kind: "hello", body: { client: "graft" } };
}

export const DIGEST_A = "a".repeat(64);
export const DIGEST_B = "b".repeat(64);

export interface OccurrenceBinding {
  readonly id: string;
  readonly repository: string;
  readonly context: string;
  readonly operation: string;
  readonly basis?: string;
  readonly inputDigest: string;
}

export const BASE_BINDING: OccurrenceBinding = {
  id: "occ-1",
  repository: "repo-1",
  context: "main",
  operation: "ingest",
  basis: DIGEST_A,
  inputDigest: DIGEST_B,
};

export function submit(requestId: number, occurrence: OccurrenceBinding, input: unknown = {}): Frame {
  return { protocol: PROTOCOL, requestId, kind: "submit", occurrence, body: { input } };
}

export function status(requestId: number, id: string): Frame {
  return { protocol: PROTOCOL, requestId, kind: "status", occurrence: { id }, body: {} };
}

export interface HelloBody extends HostIdentity {
  readonly protocol: string;
  readonly limits: Record<string, number>;
}

/**
 * Client-side compatibility check: the fields of a `hello` body that differ
 * from what the release expects. Empty means compatible; there is no
 * negotiation (packet, Host protocol).
 */
export function helloMismatches(expected: HostIdentity & { readonly protocol: string }, body: Frame): string[] {
  const mismatches: string[] = [];
  for (const field of ["protocol", "binary", "echoPin", "package"] as const) {
    if (body[field] !== expected[field]) mismatches.push(field);
  }
  return mismatches;
}
