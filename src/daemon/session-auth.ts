import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type AuthRefusal = "unknown" | "expired" | "revoked";

export interface GrantView {
  /** Opaque, receipt-safe identifier. It cannot authenticate. */
  readonly grantId: string;
  readonly roots: readonly string[];
  readonly expiresAtMs: number;
  readonly epoch: number;
}

export interface IssuedGrant {
  readonly grantId: string;
  /** Secret presented by the client. Returned once; only its digest is kept. */
  readonly credential: string;
}

export type AuthResult =
  | { readonly ok: true; readonly grant: GrantView }
  | { readonly ok: false; readonly reason: AuthRefusal };

export type PathAuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AuthRefusal | "outside-grant" };

interface GrantRecord {
  readonly grantId: string;
  readonly roots: readonly string[];
  readonly expiresAtMs: number;
  epoch: number;
  revoked: boolean;
}

function digest(credential: string): string {
  return crypto.createHash("sha256").update(credential).digest("hex");
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export class SessionGrantRegistry {
  private readonly byDigest = new Map<string, GrantRecord>();
  private readonly byId = new Map<string, GrantRecord>();
  private readonly nowMs: () => number;

  constructor(options: { readonly nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  issue(input: { readonly roots: readonly string[]; readonly ttlMs: number }): IssuedGrant {
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new RangeError("Grant ttlMs must be a positive finite number");
    }
    const roots = input.roots.map((root) => {
      if (!path.isAbsolute(root)) throw new RangeError("Grant roots must be absolute paths");
      return path.resolve(root);
    });
    const grantId = `grant_${crypto.randomBytes(16).toString("hex")}`;
    const credential = crypto.randomBytes(32).toString("base64url");
    const record: GrantRecord = {
      grantId,
      roots,
      expiresAtMs: this.nowMs() + input.ttlMs,
      epoch: 1,
      revoked: false,
    };
    this.byDigest.set(digest(credential), record);
    this.byId.set(grantId, record);
    return { grantId, credential };
  }

  authenticate(credential: string): AuthResult {
    const record = this.byDigest.get(digest(credential));
    if (record === undefined) return { ok: false, reason: "unknown" };
    if (record.revoked) return { ok: false, reason: "revoked" };
    if (this.nowMs() >= record.expiresAtMs) return { ok: false, reason: "expired" };
    return {
      ok: true,
      grant: {
        grantId: record.grantId,
        roots: [...record.roots],
        expiresAtMs: record.expiresAtMs,
        epoch: record.epoch,
      },
    };
  }

  authorizePath(credential: string, target: string): PathAuthResult {
    const auth = this.authenticate(credential);
    if (!auth.ok) return auth;
    if (!path.isAbsolute(target)) return { ok: false, reason: "outside-grant" };
    const resolved = path.resolve(target);
    return auth.grant.roots.some((root) => isInside(root, resolved))
      ? { ok: true }
      : { ok: false, reason: "outside-grant" };
  }

  revoke(grantId: string): boolean {
    const record = this.byId.get(grantId);
    if (record === undefined) return false;
    if (!record.revoked) {
      record.revoked = true;
      record.epoch += 1;
    }
    return true;
  }

  epochOf(grantId: string): number | undefined {
    return this.byId.get(grantId)?.epoch;
  }

  /** The roots a grant was issued, or undefined for an unknown grant. Daemon-side bookkeeping only. */
  rootsOf(grantId: string): readonly string[] | undefined {
    const record = this.byId.get(grantId);
    return record === undefined ? undefined : [...record.roots];
  }
}

export type SocketRestrictionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "missing" | "type" | "owner" | "mode" | "parent" };

/**
 * Verify a path is a real unix socket (not a symlink or other file), owned by
 * this user with no group or other access, in a parent directory that others
 * cannot write to.
 */
export async function verifySocketRestricted(socketPath: string): Promise<SocketRestrictionResult> {
  const stat = await fs.lstat(socketPath).catch(() => undefined);
  if (stat === undefined) return { ok: false, reason: "missing" };
  if (!stat.isSocket()) return { ok: false, reason: "type" };
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    return { ok: false, reason: "owner" };
  }
  if ((stat.mode & 0o077) !== 0) return { ok: false, reason: "mode" };
  const parent = await fs.stat(path.dirname(socketPath)).catch(() => undefined);
  if (parent === undefined || (parent.mode & 0o022) !== 0) return { ok: false, reason: "parent" };
  return { ok: true };
}
