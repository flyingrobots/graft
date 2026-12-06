import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionGrantRegistry, verifySocketRestricted } from "../../../src/daemon/session-auth.js";

function setup(ttlMs = 1000) {
  let now = 1_000_000;
  const registry = new SessionGrantRegistry({ nowMs: () => now });
  const issued = registry.issue({ roots: ["/work/server", "/work/sdk"], ttlMs });
  return { registry, issued, advance: (ms: number) => { now += ms; } };
}

describe("session grants", () => {
  it("authenticates a valid credential and exposes the grant", () => {
    const { registry, issued } = setup();
    const result = registry.authenticate(issued.credential);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.grant.grantId).toBe(issued.grantId);
      expect(result.grant.roots).toEqual(["/work/server", "/work/sdk"]);
    }
  });

  it("grants nothing to a caller who knows only the grant ID", () => {
    const { registry, issued } = setup();
    expect(registry.authenticate(issued.grantId)).toEqual({ ok: false, reason: "unknown" });
  });

  it("keeps the credential distinct from the grant ID", () => {
    const { issued } = setup();
    expect(issued.credential).not.toContain(issued.grantId);
  });

  it("never holds the plaintext credential anywhere in registry state", () => {
    const { registry, issued } = setup();
    const seen = new Set<unknown>();
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string") { strings.push(value); return; }
      if (value === null || typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      if (value instanceof Map) {
        for (const [k, v] of value) { walk(k); walk(v); }
      } else {
        for (const v of Object.values(value)) walk(v);
      }
    };
    walk(registry);
    expect(strings.length).toBeGreaterThan(0);
    expect(strings.some((s) => s.includes(issued.credential))).toBe(false);
    expect(JSON.stringify(registry.authenticate(issued.credential))).not.toContain(issued.credential);
  });

  it("refuses an expired grant and honors the exact expiry boundary", () => {
    const { registry, issued, advance } = setup(1000);
    advance(999);
    expect(registry.authenticate(issued.credential).ok).toBe(true);
    advance(1);
    expect(registry.authenticate(issued.credential)).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses a revoked grant immediately and bumps the epoch", () => {
    const { registry, issued } = setup();
    const before = registry.authenticate(issued.credential);
    expect(registry.revoke(issued.grantId)).toBe(true);
    expect(registry.authenticate(issued.credential)).toEqual({ ok: false, reason: "revoked" });
    expect(registry.epochOf(issued.grantId)).toBeGreaterThan(before.ok ? before.grant.epoch : Infinity);
  });

  it("reports false when revoking an unknown grant", () => {
    const { registry } = setup();
    expect(registry.revoke("grant_nope")).toBe(false);
  });

  it("issues distinct IDs and credentials and rejects a non-positive ttl", () => {
    const { registry, issued } = setup();
    const other = registry.issue({ roots: ["/x"], ttlMs: 10 });
    expect(other.grantId).not.toBe(issued.grantId);
    expect(other.credential).not.toBe(issued.credential);
    expect(() => registry.issue({ roots: ["/x"], ttlMs: 0 })).toThrow();
    expect(() => registry.issue({ roots: ["relative"], ttlMs: 10 })).toThrow();
  });
});

describe("root authorization", () => {
  it("allows a root itself and paths inside it", () => {
    const { registry, issued } = setup();
    expect(registry.authorizePath(issued.credential, "/work/server")).toEqual({ ok: true });
    expect(registry.authorizePath(issued.credential, "/work/sdk/src/b.ts")).toEqual({ ok: true });
  });

  it("refuses a sibling sharing a name prefix, a parent, and traversal escapes", () => {
    const { registry, issued } = setup();
    for (const p of ["/work/server-evil/a.ts", "/work", "/work/server/../other/a.ts", "relative/a.ts"]) {
      expect(registry.authorizePath(issued.credential, p)).toEqual({ ok: false, reason: "outside-grant" });
    }
  });

  it("allows an in-root entry whose name starts with two dots", () => {
    const { registry, issued } = setup();
    expect(registry.authorizePath(issued.credential, "/work/server/..foo/a.ts")).toEqual({ ok: true });
    expect(registry.authorizePath(issued.credential, "/work/server/../x")).toEqual({ ok: false, reason: "outside-grant" });
  });

  it("refuses paths for expired and revoked credentials", () => {
    const { registry, issued, advance } = setup(10);
    advance(10);
    expect(registry.authorizePath(issued.credential, "/work/server/a")).toEqual({ ok: false, reason: "expired" });
    const second = registry.issue({ roots: ["/work/server"], ttlMs: 1000 });
    registry.revoke(second.grantId);
    expect(registry.authorizePath(second.credential, "/work/server/a")).toEqual({ ok: false, reason: "revoked" });
  });
});

describe("socket restriction", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  async function socketWithMode(mode: number): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "g21-"));
    dirs.push(dir);
    const sock = path.join(dir, "s.sock");
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    await fs.chmod(sock, mode);
    // Keep the server alive until cleanup removes the directory.
    server.unref();
    return sock;
  }

  it.skipIf(process.platform === "win32")("accepts an owner-only socket", async () => {
    await expect(verifySocketRestricted(await socketWithMode(0o600))).resolves.toEqual({ ok: true });
  });

  it.skipIf(process.platform === "win32")("refuses group- or world-accessible sockets", async () => {
    for (const mode of [0o660, 0o666, 0o606]) {
      const result = await verifySocketRestricted(await socketWithMode(mode));
      expect(result).toEqual({ ok: false, reason: "mode" });
    }
  });

  it.skipIf(process.platform === "win32")("refuses a missing socket", async () => {
    await expect(verifySocketRestricted("/nonexistent/g21.sock")).resolves.toEqual({ ok: false, reason: "missing" });
  });

  it.skipIf(process.platform === "win32")("refuses a symlink to an owner-only socket", async () => {
    const sock = await socketWithMode(0o600);
    const link = path.join(path.dirname(sock), "link.sock");
    await fs.symlink(sock, link);
    await expect(verifySocketRestricted(link)).resolves.toEqual({ ok: false, reason: "type" });
  });

  it.skipIf(process.platform === "win32")("refuses a regular file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "g21-"));
    dirs.push(dir);
    const file = path.join(dir, "f");
    await fs.writeFile(file, "x", { mode: 0o600 });
    await expect(verifySocketRestricted(file)).resolves.toEqual({ ok: false, reason: "type" });
  });

  it.skipIf(process.platform === "win32")("refuses a socket in a group- or world-writable directory", async () => {
    const sock = await socketWithMode(0o600);
    await fs.chmod(path.dirname(sock), 0o770);
    await expect(verifySocketRestricted(sock)).resolves.toEqual({ ok: false, reason: "parent" });
  });

  it.skipIf(process.platform === "win32")("refuses a socket owned by another user", async () => {
    const sock = await socketWithMode(0o600);
    const real = process.getuid!();
    const spy = vi.spyOn(process, "getuid").mockReturnValue(real + 1);
    try {
      await expect(verifySocketRestricted(sock)).resolves.toEqual({ ok: false, reason: "owner" });
    } finally {
      spy.mockRestore();
    }
  });
});
