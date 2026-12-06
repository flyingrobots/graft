// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import { safeReadThroughOpenedRoot, type OpenedRootSafeReadDeps } from "../../../src/daemon/opened-root-safe-read.js";
import { ReceiptIssuer } from "../../../src/daemon/receipt-envelope.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { OpenedResourceTable, type OpenedRoot } from "../../../src/operations/opened-resource.js";

const codec = new CanonicalJsonCodec();
const supported = process.platform === "linux" || process.platform === "darwin";
const sha = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

let scratch: string;
let serverDir: string;
let sdkDir: string;
let siblingDir: string;
const held: HeldDirectory[] = [];

function build() {
  let n = 0;
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const views = new WorkspaceViewRegistry(sessions, new ResourceCapabilityStore(sessions));
  const opened = new OpenedResourceTable({ next: (kind) => `${kind}_${String(++n)}` });
  const issuer = new ReceiptIssuer({ sessions, views, opened, runtime: "daemon" });
  const deps: OpenedRootSafeReadDeps = { sessions, opened, issuer };
  return { sessions, opened, deps };
}

async function hold(opened: OpenedResourceTable, holder: string, dir: string): Promise<OpenedRoot> {
  const directory = await openRootDirectory(dir);
  held.push(directory);
  return opened.openRoot(holder, directory.opener);
}

const resolutionFor = (rootId: string) =>
  ({ kind: "scoped-directory-workspace", rootId, reason: "no-repository-in-grant" }) as const;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g32-")));
  serverDir = join(scratch, "server");
  sdkDir = join(scratch, "sdk");
  siblingDir = join(scratch, "sibling");
  for (const dir of [serverDir, sdkDir, siblingDir]) mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(serverDir, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(sdkDir, "src", "b.ts"), "export const b = 2;\n");
  writeFileSync(join(siblingDir, "src", "c.ts"), "export const c = 3;\n");
});

afterEach(async () => {
  for (const dir of held.splice(0)) await dir.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!supported)("safe_read through opened roots", () => {
  it("reads two granted roots in one session, leaves no .graft, and names the authorizing root", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir, sdkDir], ttlMs: 1000 });
    const server = await hold(opened, grant.grantId, serverDir);
    const sdk = await hold(opened, grant.grantId, sdkDir);

    const a = await safeReadThroughOpenedRoot(deps, {
      credential: grant.credential, resolution: resolutionFor(server.rootId), path: "src/a.ts", operationId: "op_1",
    }, { codec });
    const b = await safeReadThroughOpenedRoot(deps, {
      credential: grant.credential, resolution: resolutionFor(sdk.rootId), path: "src/b.ts", operationId: "op_2",
    }, { codec });

    expect(a.ok && a.result.read.content).toBe("export const a = 1;\n");
    expect(b.ok && b.result.read.content).toBe("export const b = 2;\n");
    expect(a.ok && a.result.basis?.digest).toBe(sha("export const a = 1;\n"));
    if (!a.ok || !b.ok) throw new Error("expected both reads to be allowed");
    expect(a.receipt.resourceScope).toEqual({ kind: "opened-root", rootId: server.rootId });
    expect(b.receipt.resourceScope).toEqual({ kind: "opened-root", rootId: sdk.rootId });
    expect(a.receipt.workspace).toBeNull();
    expect(a.receipt.policy.grantId).toBe(grant.grantId);
    expect(a.receipt.operationId).toBe("op_1");
    for (const dir of [serverDir, sdkDir]) expect(existsSync(join(dir, ".graft"))).toBe(false);
    const receiptText = JSON.stringify([a.receipt, a.result]);
    expect(receiptText).not.toContain(scratch);
  });

  it("refuses an unauthorized sibling root: no read and no receipt", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const other = sessions.issue({ roots: [siblingDir], ttlMs: 1000 });
    const sibling = await hold(opened, other.grantId, siblingDir);

    const outcome = await safeReadThroughOpenedRoot(deps, {
      credential: grant.credential, resolution: resolutionFor(sibling.rootId), path: "src/c.ts", operationId: "op_1",
    }, { codec });
    expect(outcome).toEqual({ ok: false, reason: "not-granted" });
    expect(await safeReadThroughOpenedRoot(deps, {
      credential: grant.credential, resolution: resolutionFor("root_never_opened"), path: "src/c.ts", operationId: "op_2",
    }, { codec })).toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses a root the credential does not hold even when the issuer would allow it", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const other = sessions.issue({ roots: [siblingDir], ttlMs: 1000 });
    const sibling = await hold(opened, other.grantId, siblingDir);
    const real = deps.issuer.forResolution.bind(deps.issuer);
    // Make the issuer say yes by issuing for the sibling's own credential.
    const stub = { forResolution: () => real(other.credential, resolutionFor(sibling.rootId), { operationId: "op", rule: "r", rootId: sibling.rootId }) } as unknown as ReceiptIssuer;
    const outcome = await safeReadThroughOpenedRoot({ ...deps, issuer: stub }, {
      credential: grant.credential, resolution: resolutionFor(sibling.rootId), path: "src/c.ts", operationId: "op_1",
    }, { codec });
    expect(outcome).toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses an object handle id used as a root", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const object = opened.openObject(grant.grantId, { readBytes: () => Promise.resolve(new Uint8Array()) });
    expect(await safeReadThroughOpenedRoot(deps, {
      credential: grant.credential, resolution: resolutionFor(object.objectId), path: "x", operationId: "op_1",
    }, { codec })).toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses unknown, revoked credentials", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const root = await hold(opened, grant.grantId, serverDir);
    const request = { resolution: resolutionFor(root.rootId), path: "src/a.ts", operationId: "op_1" };
    expect(await safeReadThroughOpenedRoot(deps, { ...request, credential: "nope" }, { codec })).toEqual({ ok: false, reason: "unknown" });
    sessions.revoke(grant.grantId);
    expect(await safeReadThroughOpenedRoot(deps, { ...request, credential: grant.credential }, { codec })).toEqual({ ok: false, reason: "revoked" });
  });

  it("returns a receipted refusal for a symlink escaping the root, without leaking the target", async () => {
    writeFileSync(join(siblingDir, "secret.txt"), "SECRET");
    symlinkSync(join(siblingDir, "secret.txt"), join(serverDir, "src", "link.ts"));
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const root = await hold(opened, grant.grantId, serverDir);
    const outcome = await safeReadThroughOpenedRoot(deps, {
      credential: grant.credential, resolution: resolutionFor(root.rootId), path: "src/link.ts", operationId: "op_1",
    }, { codec });
    if (!outcome.ok) throw new Error("expected an allowed, receipted refusal");
    expect(outcome.result.read.projection).toBe("refused");
    expect(outcome.result.read.reason).toBe("SYMLINK_REFUSED");
    expect(JSON.stringify(outcome)).not.toContain("SECRET");
  });

  it("restart: a released root id stops reading and a reopened root reads the same directory", async () => {
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const first = await hold(opened, grant.grantId, serverDir);
    const request = (rootId: string) => ({
      credential: grant.credential, resolution: resolutionFor(rootId), path: "src/a.ts", operationId: "op_1",
    });
    expect((await safeReadThroughOpenedRoot(deps, request(first.rootId), { codec })).ok).toBe(true);
    expect(opened.release(grant.grantId, first.rootId)).toBe(true);
    expect(await safeReadThroughOpenedRoot(deps, request(first.rootId), { codec })).toEqual({ ok: false, reason: "not-granted" });
    const second = await hold(opened, grant.grantId, serverDir);
    expect(second.rootId).not.toBe(first.rootId);
    const again = await safeReadThroughOpenedRoot(deps, request(second.rootId), { codec });
    expect(again.ok && again.result.read.content).toBe("export const a = 1;\n");
  });

  it("concurrency: every read under a racing writer matches exactly one written version", async () => {
    const versions = Array.from({ length: 4 }, (_, i) => `export const v = ${String(i)};\n`.padEnd(2048, "/"));
    const file = join(serverDir, "src", "race.ts");
    writeFileSync(file, versions[0]!);
    const { sessions, opened, deps } = build();
    const grant = sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const root = await hold(opened, grant.grantId, serverDir);
    const race = { stop: false };
    const writer = (async () => {
      let i = 0;
      while (!race.stop) {
        writeFileSync(join(serverDir, "src", "race.tmp"), versions[++i % versions.length]!);
        // rename is atomic, so each version is wholly present or absent.
        renameSync(join(serverDir, "src", "race.tmp"), file);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const outcomes = await Promise.all(Array.from({ length: 60 }, () =>
      safeReadThroughOpenedRoot(deps, {
        credential: grant.credential, resolution: resolutionFor(root.rootId), path: "src/race.ts", operationId: "op",
      }, { codec })));
    race.stop = true;
    await writer;
    const digests = new Map(versions.map((v) => [sha(v), v]));
    for (const outcome of outcomes) {
      if (!outcome.ok) throw new Error("grant must hold throughout");
      if (outcome.result.read.projection === "error") continue;
      const digest = outcome.result.basis?.digest ?? "";
      expect(digests.has(digest)).toBe(true);
      expect(outcome.result.read.content).toBe(digests.get(digest));
    }
    expect(outcomes.some((o) => o.ok && o.result.basis !== null)).toBe(true);
    expect(readdirSync(serverDir).includes(".graft")).toBe(false);
  });
});
