// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import {
  isEphemeralFallbackReceipt,
  resolveFallback,
  safeReadWithEphemeralFallback,
  type EphemeralFallbackDeps,
  type EphemeralFallbackReceipt,
  type PrimaryResult,
} from "../../../src/daemon/ephemeral-fallback.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import type { OpenedRootSafeReadResult } from "../../../src/operations/opened-root-safe-read.js";
import { OpenedResourceTable, type BeneathRootOpener, type OpenedRoot } from "../../../src/operations/opened-resource.js";

const codec = new CanonicalJsonCodec();
const supported = process.platform === "linux" || process.platform === "darwin";

let scratch: string;
let serverDir: string;
let sdkDir: string;
const held: HeldDirectory[] = [];

function build() {
  let n = 0;
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const views = new WorkspaceViewRegistry(sessions, new ResourceCapabilityStore(sessions));
  const opened = new OpenedResourceTable({ next: (kind) => `${kind}_${String(++n)}` });
  const deps: EphemeralFallbackDeps = { sessions, views, opened };
  return { sessions, opened, deps };
}

async function hold(opened: OpenedResourceTable, holder: string, dir: string, wrap?: (o: BeneathRootOpener) => BeneathRootOpener): Promise<OpenedRoot> {
  const directory = await openRootDirectory(dir);
  held.push(directory);
  return opened.openRoot(holder, wrap === undefined ? directory.opener : wrap(directory.opener));
}

/** Narrows an outcome to a fallback read; throws if the daemon path or a refusal answered. */
function fallbackRead(out: { readonly ok: boolean }): { receipt: EphemeralFallbackReceipt; result: OpenedRootSafeReadResult } {
  const read = out as { ok: true; receipt: unknown; result: OpenedRootSafeReadResult };
  if (!out.ok || !isEphemeralFallbackReceipt(read.receipt)) throw new Error("expected an ephemeral fallback read");
  return { receipt: read.receipt, result: read.result };
}

const down = (failure: "daemon-unavailable" | "protocol-incompatible" | "store-unwritable") => (): Promise<PrimaryResult> => Promise.resolve({ ok: false, reason: failure });

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g38-")));
  serverDir = join(scratch, "server");
  sdkDir = join(scratch, "sdk");
  for (const dir of [serverDir, sdkDir]) mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(serverDir, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(sdkDir, "src", "b.ts"), "export const b = 2;\n");
});

afterEach(async () => {
  for (const dir of held.splice(0)) await dir.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe("resolveFallback", () => {
  it.each(["daemon-unavailable", "protocol-incompatible", "store-unwritable"] as const)("allows current-state on %s with none storage", (failure) => {
    const decision = resolveFallback({ operation: "current-state", failure, policyEquivalent: true });
    expect(decision).toEqual({ allowed: true, runtime: "in-process-fallback", storage: { registry: "none", cache: "none" } });
    expect(Object.isFrozen(decision)).toBe(true);
  });

  it("refuses history and a non-equivalent operation", () => {
    expect(resolveFallback({ operation: "history", failure: "daemon-unavailable", policyEquivalent: true }))
      .toEqual({ allowed: false, reason: "history-requires-daemon" });
    expect(resolveFallback({ operation: "current-state", failure: "protocol-incompatible", policyEquivalent: false }))
      .toEqual({ allowed: false, reason: "not-policy-equivalent" });
  });

  it("rejects unknown, inherited, non-enum and own __proto__ fields", () => {
    const base = { operation: "current-state", failure: "daemon-unavailable", policyEquivalent: true };
    expect(() => resolveFallback({ ...base, extra: 1 } as never)).toThrow(RangeError);
    expect(() => resolveFallback({ ...base, failure: "other" } as never)).toThrow(RangeError);
    expect(() => resolveFallback({ ...base, policyEquivalent: "yes" } as never)).toThrow(RangeError);
    expect(() => resolveFallback(Object.assign(Object.create({ operation: "history" }), { failure: "daemon-unavailable", policyEquivalent: true }) as never)).toThrow(RangeError);
    const proto = JSON.parse('{"operation":"current-state","failure":"daemon-unavailable","policyEquivalent":true,"__proto__":{"x":1}}') as never;
    expect(() => resolveFallback(proto)).toThrow(RangeError);
  });
});

describe.skipIf(!supported)("safeReadWithEphemeralFallback", () => {
  it.each(["daemon-unavailable", "protocol-incompatible", "store-unwritable"] as const)("reads two granted roots in-process on %s and reports none storage", async (failure) => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir, sdkDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    const sdk = await hold(opened, grant.grantId, sdkDir);
    const a = await safeReadWithEphemeralFallback(deps, { credential: grant.credential, rootId: server.rootId, path: "src/a.ts", operationId: "op_1" }, { codec }, down(failure));
    const b = await safeReadWithEphemeralFallback(deps, { credential: grant.credential, rootId: sdk.rootId, path: "src/b.ts", operationId: "op_2" }, { codec }, down(failure));
    const [ra, rb] = [fallbackRead(a), fallbackRead(b)];
    expect(ra.result.read.content).toBe("export const a = 1;\n");
    expect(rb.result.read.content).toBe("export const b = 2;\n");
    expect(ra.receipt.runtime).toBe("in-process-fallback");
    expect(ra.receipt.storage).toEqual({ registry: "none", cache: "none" });
    expect(ra.receipt.workspace).toBeNull();
    expect(ra.receipt.resourceScope).toEqual({ kind: "opened-root", rootId: server.rootId });
    expect(rb.receipt.resourceScope).toEqual({ kind: "opened-root", rootId: sdk.rootId });
    expect(ra.receipt.policy.grantId).toBe(grant.grantId);
    expect(isEphemeralFallbackReceipt(ra.receipt)).toBe(true);
    for (const dir of [serverDir, sdkDir]) expect(existsSync(join(dir, ".graft"))).toBe(false);
    expect(JSON.stringify(ra.receipt)).not.toContain(scratch);
  });

  it("applies the same policy as the daemon path: a secret file is refused, not delivered", async () => {
    const { sessions, opened, deps } = build();
    writeFileSync(join(serverDir, ".env"), "TOKEN=abc\n");
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    const out = await safeReadWithEphemeralFallback(deps, { credential: grant.credential, rootId: server.rootId, path: ".env", operationId: "op_1" }, { codec }, down("daemon-unavailable"));
    const { result } = fallbackRead(out);
    expect(result.read.projection).toBe("refused");
    expect(result.read.content).toBeUndefined();
    expect(result.basis).toBeNull();
  });

  it("returns the daemon's answer unchanged and does not read in-process", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    let reads = 0;
    const counting = (o: BeneathRootOpener): BeneathRootOpener => ({ ...o, openBeneath: (p) => { reads += 1; return o.openBeneath(p); } });
    const counted = await hold(opened, grant.grantId, serverDir, counting);
    const refusal: PrimaryResult = { ok: false, reason: "not-granted" };
    const out = await safeReadWithEphemeralFallback(deps, { credential: grant.credential, rootId: counted.rootId, path: "src/a.ts", operationId: "op_1" }, { codec }, () => Promise.resolve(refusal));
    expect(out).toEqual({ ok: false, reason: "not-granted" });
    expect(reads).toBe(0);
    expect(server.rootId).not.toBe(counted.rootId);
  });

  it("refuses an unauthorized sibling root and a foreign credential without revealing the failure", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const other = sessions.issue({ roots: [sdkDir], ttlMs: 1000 });
    const sdk = await hold(opened, other.grantId, sdkDir);
    const sibling = await safeReadWithEphemeralFallback(deps, { credential: grant.credential, rootId: sdk.rootId, path: "src/b.ts", operationId: "op_1" }, { codec }, down("store-unwritable"));
    expect(sibling).toEqual({ ok: false, reason: "not-granted" });
    const unknown = await safeReadWithEphemeralFallback(deps, { credential: "nope", rootId: sdk.rootId, path: "src/b.ts", operationId: "op_2" }, { codec }, down("store-unwritable"));
    expect(unknown).toEqual({ ok: false, reason: "unknown" });
    sessions.revoke(grant.grantId);
    const revoked = await safeReadWithEphemeralFallback(deps, { credential: grant.credential, rootId: sdk.rootId, path: "src/b.ts", operationId: "op_3" }, { codec }, down("store-unwritable"));
    expect(revoked).toEqual({ ok: false, reason: "revoked" });
  });

  it("re-checks authorization after the primary await and after the read", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    const request = { credential: grant.credential, rootId: server.rootId, path: "src/a.ts", operationId: "op_1" };
    const revokedDuringPrimary = await safeReadWithEphemeralFallback(deps, request, { codec }, () => {
      sessions.revoke(grant.grantId);
      return Promise.resolve<PrimaryResult>({ ok: false, reason: "daemon-unavailable" });
    });
    expect(revokedDuringPrimary).toEqual({ ok: false, reason: "revoked" });

    const g2 = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const r2 = await hold(opened, g2.grantId, serverDir, (o) => ({
      ...o,
      openBeneath: async (p) => { const bytes = await o.openBeneath(p); sessions.revoke(g2.grantId); return bytes; },
    }));
    const revokedDuringRead = await safeReadWithEphemeralFallback(deps, { ...request, credential: g2.credential, rootId: r2.rootId }, { codec }, down("daemon-unavailable"));
    expect(revokedDuringRead).toEqual({ ok: false, reason: "revoked" });
  });

  it("rejects unknown, inherited and non-string request fields, including an own __proto__", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    let primaryCalls = 0;
    const primary = (): Promise<PrimaryResult> => { primaryCalls += 1; return Promise.resolve({ ok: false, reason: "daemon-unavailable" }); };
    const good = { credential: grant.credential, rootId: server.rootId, path: "src/a.ts", operationId: "op_1" };
    const bad: unknown[] = [
      { ...good, extra: 1 },
      { ...good, path: 3 },
      Object.assign(Object.create({ path: "src/a.ts" }), { credential: good.credential, rootId: good.rootId, operationId: "op_1" }),
      JSON.parse(`{"credential":"${grant.credential}","rootId":"${server.rootId}","path":"src/a.ts","operationId":"op_1","__proto__":{"x":1}}`),
    ];
    for (const request of bad) {
      await expect(safeReadWithEphemeralFallback(deps, request as never, { codec }, primary)).rejects.toThrow(RangeError);
    }
    expect(primaryCalls).toBe(0);
  });

  it("reads the request once: a getter that changes after validation cannot redirect the read", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir, sdkDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    let reads = 0;
    const request = {
      credential: grant.credential, rootId: server.rootId, operationId: "op_1",
      get path() { reads += 1; return reads === 1 ? "src/a.ts" : "src/other.ts"; },
    };
    const out = await safeReadWithEphemeralFallback(deps, request, { codec }, down("daemon-unavailable"));
    expect(reads).toBe(1);
    expect(fallbackRead(out).result.read.content).toBe("export const a = 1;\n");
  });

  it("the receipt guard rejects unknown, inherited and non-string-ID fields", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    const out = await safeReadWithEphemeralFallback(deps, { credential: grant.credential, rootId: server.rootId, path: "src/a.ts", operationId: "op_1" }, { codec }, down("daemon-unavailable"));
    const { receipt } = fallbackRead(out);
    expect(isEphemeralFallbackReceipt({ ...receipt, extra: 1 })).toBe(false);
    expect(isEphemeralFallbackReceipt({ ...receipt, runtime: "daemon" })).toBe(false);
    expect(isEphemeralFallbackReceipt({ ...receipt, storage: { registry: "memory", cache: "none", x: 1 } })).toBe(false);
    expect(isEphemeralFallbackReceipt({ ...receipt, operationId: 7 })).toBe(false);
    expect(isEphemeralFallbackReceipt({ ...receipt, policy: { ...receipt.policy, grantId: 7 } })).toBe(false);
    expect(isEphemeralFallbackReceipt(Object.assign(Object.create(receipt), {}))).toBe(false);
  });
});
