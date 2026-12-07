// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { createFileObjectReader } from "../../../src/adapters/file-object-reader.js";
import { safeReadThroughFileObject, type FileObjectSafeReadDeps } from "../../../src/daemon/file-object-safe-read.js";
import { ReceiptIssuer } from "../../../src/daemon/receipt-envelope.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { safeReadFileObject } from "../../../src/operations/file-object-safe-read.js";
import {
  FileObjectHandle,
  OpenedResourceRefusal,
  OpenedResourceTable,
  type OpenedObjectReader,
  type OpenedResourceRefusalCode,
} from "../../../src/operations/opened-resource.js";

const codec = new CanonicalJsonCodec();
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const reading = (bytes: Uint8Array): OpenedObjectReader & { calls: number } => {
  const reader = { calls: 0, readBytes() { reader.calls++; return Promise.resolve(bytes); } };
  return reader;
};
const refusing = (code: OpenedResourceRefusalCode): OpenedObjectReader => ({
  readBytes: () => Promise.reject(new OpenedResourceRefusal(code, "refused")),
});
const READ_KEYS = ["actual", "content", "projection", "reason", "thresholds"];

describe("safeReadFileObject", () => {
  it("returns content and a basis equal to the digest of the observed bytes, with only closed fields", async () => {
    const bytes = enc("export const a = 1;\n");
    const reader = reading(bytes);
    const result = await safeReadFileObject(new FileObjectHandle("object_1", reader), { codec });
    expect(Object.keys(result).sort()).toEqual(["basis", "read", "resourceScope"]);
    expect(Object.keys(result.read).sort()).toEqual(READ_KEYS);
    expect(result.read.content).toBe("export const a = 1;\n");
    expect(result.basis).toEqual({ digest: sha(bytes), bytes: bytes.byteLength });
    expect(result.resourceScope).toEqual({ kind: "file-object", objectId: "object_1" });
    expect(reader.calls).toBe(1);
  });

  it("has no name to leak: the result carries no path", async () => {
    const result = await safeReadFileObject(new FileObjectHandle("object_1", reading(enc("x"))), { codec });
    expect("path" in result.read).toBe(false);
  });

  it("ignores a caller-supplied policy path so a name cannot steer policy", async () => {
    const options = { codec, policyPath: ".env" } as never;
    const result = await safeReadFileObject(new FileObjectHandle("object_1", reading(enc("x"))), options);
    expect(result.read.projection).toBe("content");
  });

  it("refuses an invalid-UTF-8 object without a basis", async () => {
    const result = await safeReadFileObject(new FileObjectHandle("o", reading(new Uint8Array([0xff, 0xfe]))), { codec });
    expect(result.read.projection).toBe("refused");
    expect(result.basis).toBeNull();
  });

  it.each(["SPECIAL_FILE", "TOO_LARGE", "OPEN_FAILED"] as const)("turns a %s refusal into a refused result with no basis", async (code) => {
    const result = await safeReadFileObject(new FileObjectHandle("o", refusing(code)), { codec });
    expect(result.read).toEqual({ projection: "refused", reason: code });
    expect(result.basis).toBeNull();
  });

  it("propagates unknown reader failures instead of masking them as refusals", async () => {
    const boom: OpenedObjectReader = { readBytes: () => Promise.reject(new Error("bug")) };
    await expect(safeReadFileObject(new FileObjectHandle("o", boom), { codec })).rejects.toThrow("bug");
  });

  it("returns fresh nested values, never the policy's own objects", async () => {
    const source = Array.from({ length: 400 }, (_, i) => `export function f${String(i)}() { return ${String(i)}; }`).join("\n");
    const bytes = enc(`${source}\n`);
    const handle = new FileObjectHandle("o", reading(bytes));
    const first = await safeReadFileObject(handle, { codec });
    const second = await safeReadFileObject(handle, { codec });
    expect(first.read).toEqual(second.read);
    if (first.read.outline !== undefined && second.read.outline !== undefined) {
      expect(first.read.outline).not.toBe(second.read.outline);
    }
  });
});

describe("createFileObjectReader", () => {
  let scratch: string;
  beforeEach(() => { scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g31-"))); });
  afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });
  const openFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;

  it("reads the same bytes on repeated reads from one descriptor", async () => {
    const file = join(scratch, "a.txt");
    writeFileSync(file, "hello");
    const handle = await open(file, openFlags);
    try {
      const reader = createFileObjectReader(handle, { maxBytes: 1024 });
      expect(new TextDecoder().decode(await reader.readBytes())).toBe("hello");
      expect(new TextDecoder().decode(await reader.readBytes())).toBe("hello");
    } finally { await handle.close(); }
  });

  it("refuses a directory and a FIFO as special files", async () => {
    mkdirSync(join(scratch, "dir"));
    execFileSync("mkfifo", [join(scratch, "pipe")]);
    for (const name of ["dir", "pipe"]) {
      const handle = await open(join(scratch, name), openFlags);
      try {
        await expect(createFileObjectReader(handle, { maxBytes: 1024 }).readBytes())
          .rejects.toMatchObject({ code: "SPECIAL_FILE" });
      } finally { await handle.close(); }
    }
  });

  it("refuses a file over the bound", async () => {
    const file = join(scratch, "big");
    writeFileSync(file, new Uint8Array(100));
    const handle = await open(file, openFlags);
    try {
      await expect(createFileObjectReader(handle, { maxBytes: 99 }).readBytes()).rejects.toMatchObject({ code: "TOO_LARGE" });
      expect((await createFileObjectReader(handle, { maxBytes: 100 }).readBytes()).byteLength).toBe(100);
    } finally { await handle.close(); }
  });

  it("refuses a file that grows past the bound after the size check", async () => {
    const file = join(scratch, "grow");
    writeFileSync(file, new Uint8Array(10));
    const handle = await open(file, openFlags);
    try {
      const reader = createFileObjectReader(handle, {
        maxBytes: 20,
        afterStat: () => { writeFileSync(file, new Uint8Array(500)); },
      });
      await expect(reader.readBytes()).rejects.toMatchObject({ code: "TOO_LARGE" });
    } finally { await handle.close(); }
  });

  it("reads the opened object even if its path is later replaced", async () => {
    const file = join(scratch, "swap.txt");
    writeFileSync(file, "original");
    const handle = await open(file, openFlags);
    try {
      rmSync(file);
      symlinkSync(join(scratch, "elsewhere"), file);
      expect(new TextDecoder().decode(await createFileObjectReader(handle, { maxBytes: 64 }).readBytes())).toBe("original");
    } finally { await handle.close(); }
  });

  it("rejects an invalid bound", () => {
    expect(() => createFileObjectReader({} as never, { maxBytes: -1 })).toThrow(RangeError);
  });
});

describe("safeReadThroughFileObject", () => {
  function build() {
    let n = 0;
    const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
    const views = new WorkspaceViewRegistry(sessions, new ResourceCapabilityStore(sessions));
    const opened = new OpenedResourceTable({ next: (kind) => `${kind}_${String(++n)}` });
    const issuer = new ReceiptIssuer({ sessions, views, opened, runtime: "daemon" });
    const deps: FileObjectSafeReadDeps = { sessions, opened, issuer };
    return { sessions, opened, deps };
  }
  const request = (credential: string, objectId: string, operationId = "op_1") => ({ credential, objectId, operationId });

  it("reads two granted objects in one session with object-only receipts and no .graft", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/server", "/work/sdk"], ttlMs: 1000 });
    const a = opened.openObject(grant.grantId, reading(enc("export const a = 1;\n")));
    const b = opened.openObject(grant.grantId, reading(enc("export const b = 2;\n")));
    const ra = await safeReadThroughFileObject(deps, request(grant.credential, a.objectId, "op_1"), { codec });
    const rb = await safeReadThroughFileObject(deps, request(grant.credential, b.objectId, "op_2"), { codec });
    if (!ra.ok || !rb.ok) throw new Error("expected both reads to be allowed");
    expect(ra.result.read.content).toBe("export const a = 1;\n");
    expect(rb.result.read.content).toBe("export const b = 2;\n");
    expect(ra.receipt.resourceScope).toEqual({ kind: "file-object", objectId: a.objectId });
    expect(rb.receipt.resourceScope).toEqual({ kind: "file-object", objectId: b.objectId });
    expect(ra.receipt.workspace).toBeNull();
    expect(ra.receipt.workspaceView).toBeNull();
    expect(ra.receipt.policy.grantId).toBe(grant.grantId);
    expect(ra.receipt.resolution).toEqual({ kind: "object-only-operation" });
    expect(existsSync("/work/server/.graft")).toBe(false);
  });

  it("refuses a sibling grant's object, a foreign id and an unknown id with no read and no receipt", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const other = sessions.issue({ roots: ["/work/b"], ttlMs: 1000 });
    const reader = reading(enc("secret"));
    const theirs = opened.openObject(other.grantId, reader);
    expect(await safeReadThroughFileObject(deps, request(grant.credential, theirs.objectId), { codec })).toEqual({ ok: false, reason: "not-granted" });
    expect(await safeReadThroughFileObject(deps, request(grant.credential, "object_never"), { codec })).toEqual({ ok: false, reason: "not-granted" });
    expect(reader.calls).toBe(0);
  });

  it("refuses an opened-root id used as an object", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const root = opened.openRoot(grant.grantId, { openBeneath: () => Promise.reject(new Error("must not read")) });
    expect(await safeReadThroughFileObject(deps, request(grant.credential, root.rootId), { codec })).toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses unknown and revoked credentials without reading", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const reader = reading(enc("x"));
    const object = opened.openObject(grant.grantId, reader);
    expect(await safeReadThroughFileObject(deps, request("nope", object.objectId), { codec })).toEqual({ ok: false, reason: "unknown" });
    sessions.revoke(grant.grantId);
    expect(await safeReadThroughFileObject(deps, request(grant.credential, object.objectId), { codec })).toEqual({ ok: false, reason: "revoked" });
    expect(reader.calls).toBe(0);
  });

  it("restart: a released id refuses and a reopened object reads", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const first = opened.openObject(grant.grantId, reading(enc("one")));
    expect((await safeReadThroughFileObject(deps, request(grant.credential, first.objectId), { codec })).ok).toBe(true);
    opened.release(grant.grantId, first.objectId);
    expect(await safeReadThroughFileObject(deps, request(grant.credential, first.objectId), { codec })).toEqual({ ok: false, reason: "not-granted" });
    const second = opened.openObject(grant.grantId, reading(enc("two")));
    const again = await safeReadThroughFileObject(deps, request(grant.credential, second.objectId), { codec });
    expect(again.ok && again.result.read.content).toBe("two");
  });

  it("discloses nothing when the object is released during the read", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    let objectId = "";
    const racing: OpenedObjectReader = {
      readBytes: () => { opened.release(grant.grantId, objectId); return Promise.resolve(enc("SECRET")); },
    };
    objectId = opened.openObject(grant.grantId, racing).objectId;
    const outcome = await safeReadThroughFileObject(deps, request(grant.credential, objectId), { codec });
    expect(outcome).toEqual({ ok: false, reason: "not-granted" });
  });

  it("discloses nothing, not even a refusal, when the grant is revoked during the read", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const racing: OpenedObjectReader = {
      readBytes: () => { sessions.revoke(grant.grantId); return Promise.reject(new OpenedResourceRefusal("SPECIAL_FILE", "pipe")); },
    };
    const object = opened.openObject(grant.grantId, racing);
    expect(await safeReadThroughFileObject(deps, request(grant.credential, object.objectId), { codec })).toEqual({ ok: false, reason: "revoked" });
  });

  it("returns a receipted refusal for a special file with no digest", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const object = opened.openObject(grant.grantId, refusing("SPECIAL_FILE"));
    const outcome = await safeReadThroughFileObject(deps, request(grant.credential, object.objectId), { codec });
    if (!outcome.ok) throw new Error("expected a receipted refusal");
    expect(outcome.result.read).toEqual({ projection: "refused", reason: "SPECIAL_FILE" });
    expect(outcome.result.basis).toBeNull();
  });

  it("rejects unknown, inherited and non-string request fields", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const reader = reading(enc("x"));
    const object = opened.openObject(grant.grantId, reader);
    const good = request(grant.credential, object.objectId);
    await expect(safeReadThroughFileObject(deps, { ...good, path: "x" } as never, { codec })).rejects.toThrow(TypeError);
    await expect(safeReadThroughFileObject(deps, { ...good, objectId: 7 } as never, { codec })).rejects.toThrow(TypeError);
    await expect(safeReadThroughFileObject(deps, Object.create(good) as never, { codec })).rejects.toThrow(TypeError);
    expect(reader.calls).toBe(0);
  });

  it("does not echo or retain the caller's request object", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: ["/work/a"], ttlMs: 1000 });
    const object = opened.openObject(grant.grantId, reading(enc("x")));
    const outcome = await safeReadThroughFileObject(deps, request(grant.credential, object.objectId), { codec });
    if (!outcome.ok) throw new Error("expected allowed");
    expect(JSON.stringify(outcome)).not.toContain(grant.credential);
    expect(Object.keys(outcome).sort()).toEqual(["ok", "receipt", "result"]);
  });
});
