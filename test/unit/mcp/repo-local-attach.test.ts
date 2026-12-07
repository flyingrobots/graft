import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createIncarnationRecords, type IncarnationRecord, type IncarnationStatus } from "../../../src/mcp/incarnation-records.js";
import {
  createRepoLocalAttachService,
  type RepoLocalAttachHooks,
  type RepoLocalAttachInput,
} from "../../../src/mcp/repo-local-attach.js";
import { repoLocalBindingPath } from "../../../src/mcp/repo-local-init.js";

const PROVIDER = { kind: "echo-native", adapter: "echo" } as const;
const NOW = "2026-12-06T00:00:00.000Z";
const fastClock = { nowNs: (): bigint => BigInt(Date.now() + 60_000) * 1_000_000n, sleep: (): Promise<void> => Promise.resolve() };

describe("repo-local portable attachment validation", () => {
  let tmp: string;
  let home: string;
  let repo: string;
  let sessions: SessionGrantRegistry;
  let caps: ResourceCapabilityStore;
  let credential: string;
  let grantId: string;
  const ws = generateTypedId("workspace");
  const inc = generateTypedId("incarnation");
  const hb = generateTypedId("historyBinding");
  const hs = generateTypedId("historyStore");

  const manifestOf = (over: Record<string, unknown> = {}) => ({
    schemaVersion: 1, kind: "graft-repo-local-history", historyStoreId: hs, provider: { ...PROVIDER },
    providerDir: `history/${hb}/provider`, ...over,
  });
  const provider = (): string => path.join(repo, ".graft", "history", hb, "provider");
  const plantClone = (manifest: unknown = manifestOf()): void => {
    fs.mkdirSync(provider(), { recursive: true });
    fs.writeFileSync(path.join(repo, ".graft", "manifest.json"), JSON.stringify(manifest));
    fs.writeFileSync(path.join(provider(), "data.bin"), "history bytes");
  };
  const incRecord = (status: IncarnationStatus = "confirmed", over: Partial<IncarnationRecord> = {}, id = inc): IncarnationRecord => ({
    schemaVersion: 1, workspaceId: ws, incarnationId: id, incarnationStatus: status,
    evidence: { canonicalRoot: repo }, createdAt: NOW, updatedAt: NOW, ...over,
  });
  const seedIncarnation = async (status: IncarnationStatus = "confirmed", over: Partial<IncarnationRecord> = {}) => {
    await createIncarnationRecords({ root: home }).create(incRecord(status, over));
  };
  const grant = (c: ResourceCapabilityStore, id: string, ids: string[]): void => {
    c.attach(id, { capability: "workspace-manage-history", resource: { kind: "workspace", ids: [ws] }, actions: ["relink"] });
    c.attach(id, { capability: "workspace-manage-history", resource: { kind: "history-binding", ids }, actions: ["relink"] });
  };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-rla-")));
    home = path.join(tmp, "home");
    repo = path.join(tmp, "clone");
    fs.mkdirSync(repo);
    sessions = new SessionGrantRegistry({ nowMs: () => Date.now() });
    caps = new ResourceCapabilityStore(sessions);
    const issued = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
    credential = issued.credential;
    grantId = issued.grantId;
    grant(caps, grantId, [hb]);
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const service = (hooks?: RepoLocalAttachHooks, root = home) =>
    createRepoLocalAttachService({ root, capabilities: caps, storeClock: fastClock, ...(hooks === undefined ? {} : { hooks }) });
  const request = (over: Record<string, unknown> = {}): RepoLocalAttachInput => ({
    credential, workspaceId: ws, incarnationId: inc, repoRoot: repo, expectedHistoryStoreId: hs, ...over,
  }) as RepoLocalAttachInput;
  const bindingFile = (): string => path.join(home, repoLocalBindingPath({ workspaceId: ws, historyBindingId: hb }));
  const snapshotHome = (dir = home): string[] => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? [`${full}/`, ...snapshotHome(full)] : [`${full}:${fs.readFileSync(full, "utf8")}`];
    }).sort();
  };

  it("attaches a second clone after validating the claim, in the shape G9.5 writes", async () => {
    plantClone();
    await seedIncarnation();
    const result = await service().attach(request());
    expect(result).toMatchObject({ status: "attached", workspaceId: ws, historyBindingId: hb, historyStoreId: hs, incarnationId: inc });
    expect(Object.keys(result).sort()).toEqual(["historyBindingId", "historyStoreId", "incarnationId", "status", "storeDigest", "workspaceId"]);
    expect((result as { storeDigest: string }).storeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(fs.readFileSync(bindingFile(), "utf8"))).toMatchObject({
      data: { schemaVersion: 1, workspaceId: ws, historyBindingId: hb, historyStoreId: hs, storage: "repo-local", provider: PROVIDER },
    });
    expect(await service().readBinding({ workspaceId: ws, historyBindingId: hb })).toMatchObject({ status: "ok" });
    // Idempotent and restart-safe: a fresh service sees the same mapping.
    expect(await service().attach(request())).toMatchObject({ status: "already-attached", historyStoreId: hs });
  });

  it("changes the digest when store content changes", async () => {
    plantClone();
    await seedIncarnation();
    const first = await service().validate(request());
    fs.writeFileSync(path.join(provider(), "data.bin"), "other bytes");
    const second = await service().validate(request());
    expect(first).toMatchObject({ status: "valid" });
    expect((first as { storeDigest: string }).storeDigest).not.toBe((second as { storeDigest: string }).storeDigest);
  });

  describe("refusals attach nothing", () => {
    const refusals: readonly (readonly [string, () => Promise<void>, Record<string, unknown>, string])[] = [
      ["an unconfirmed incarnation", () => seedIncarnation("suspect"), {}, "INCARNATION_NOT_CONFIRMED"],
      ["an unknown incarnation", () => seedIncarnation("unknown"), {}, "INCARNATION_NOT_CONFIRMED"],
      ["a replaced incarnation", () => seedIncarnation("replaced"), {}, "INCARNATION_NOT_CONFIRMED"],
      ["an absent incarnation", () => Promise.resolve(), {}, "INCARNATION_NOT_CONFIRMED"],
      ["an incarnation for another root", () => seedIncarnation("confirmed", { evidence: { canonicalRoot: path.join(tmp, "elsewhere") } }), {}, "INCARNATION_ROOT_MISMATCH"],
      ["a different expected store id", () => seedIncarnation(), { expectedHistoryStoreId: generateTypedId("historyStore") }, "STORE_ID_MISMATCH"],
    ];
    for (const [name, seed, over, reason] of refusals) {
      it(`refuses ${name}`, async () => {
        plantClone();
        await seed();
        expect(await service().attach(request(over))).toEqual({ status: "refused", reason });
        expect(fs.existsSync(bindingFile())).toBe(false);
      });
    }

    it("refuses an absent manifest and an invalid manifest", async () => {
      await seedIncarnation();
      expect(await service().attach(request())).toEqual({ status: "refused", reason: "MANIFEST_ABSENT" });
      plantClone({ ...manifestOf(), extra: true });
      expect(await service().attach(request())).toEqual({ status: "refused", reason: "MANIFEST_INVALID" });
      plantClone(manifestOf({ historyStoreId: 7 }));
      expect(await service().attach(request())).toEqual({ status: "refused", reason: "MANIFEST_INVALID" });
      expect(fs.existsSync(bindingFile())).toBe(false);
    });

    it("never echoes a hostile claim", async () => {
      const claimed = generateTypedId("historyStore");
      plantClone(manifestOf({ historyStoreId: claimed }));
      await seedIncarnation();
      const text = JSON.stringify(await service().attach(request()));
      expect(text).not.toContain(claimed);
      expect(text).not.toContain(tmp);
    });

    const plantings: readonly (readonly [string, () => void])[] = [
      ["a symlink in the store", () => { fs.symlinkSync(tmp, path.join(provider(), "link")); }],
      ["a FIFO in the store", () => { execFileSync("mkfifo", [path.join(provider(), "pipe")]); }],
      ["a hard-linked file in the store", () => { fs.linkSync(path.join(provider(), "data.bin"), path.join(tmp, "alias")); }],
      ["a symlinked provider directory", () => {
        const real = path.join(tmp, "real-provider");
        fs.renameSync(provider(), real);
        fs.symlinkSync(real, provider());
      }],
      ["a symlinked .graft", () => {
        const real = path.join(tmp, "real-graft");
        fs.renameSync(path.join(repo, ".graft"), real);
        fs.symlinkSync(real, path.join(repo, ".graft"));
      }],
    ];
    for (const [name, plant] of plantings) {
      it(`refuses ${name}`, async () => {
        plantClone();
        await seedIncarnation();
        plant();
        const result = await service().attach(request());
        expect(result).toMatchObject({ status: "refused" });
        expect(["STORE_INVALID", "MANIFEST_INVALID"]).toContain((result as { reason: string }).reason);
        expect(fs.existsSync(bindingFile())).toBe(false);
      });
    }

    it("refuses a store larger than the content bound", async () => {
      plantClone();
      await seedIncarnation();
      const svc = createRepoLocalAttachService({ root: home, capabilities: caps, storeClock: fastClock, maxStoreBytes: 4 });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "STORE_INVALID" });
    });
  });

  describe("authorization", () => {
    it("does not read the store for a caller with no authority at all", async () => {
      plantClone({ ...manifestOf(), extra: true });
      const bare = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
      expect(await service().attach(request({ credential: bare.credential }))).toEqual({ status: "refused", reason: "NOT_AUTHORIZED" });
    });

    it("refuses callers without relink on the workspace and the claimed binding, revealing nothing", async () => {
      plantClone();
      const bare = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
      const other = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
      grant(caps, other.grantId, [generateTypedId("historyBinding")]);
      const wsOnly = sessions.issue({ roots: [repo], ttlMs: 3_600_000 });
      caps.attach(wsOnly.grantId, { capability: "workspace-manage-history", resource: { kind: "workspace", ids: [ws] }, actions: ["relink"] });
      await seedIncarnation();
      for (const c of [bare.credential, other.credential, wsOnly.credential]) {
        expect(await service().attach(request({ credential: c }))).toEqual({ status: "refused", reason: "NOT_AUTHORIZED" });
        expect(await service().validate(request({ credential: c }))).toEqual({ status: "refused", reason: "NOT_AUTHORIZED" });
      }
    });

    it("re-checks authorization before a refusal that reveals store state", async () => {
      plantClone();
      await seedIncarnation();
      const svc = service({ afterClaims: () => { sessions.revoke(grantId); } });
      const wrongId = request({ expectedHistoryStoreId: generateTypedId("historyStore") });
      expect(await svc.attach(wrongId)).toEqual({ status: "refused", reason: "NOT_AUTHORIZED" });
    });

    it("re-checks authorization before every refusal that reveals store state", async () => {
      plantClone();
      await seedIncarnation("suspect");
      const svc = service({ beforeRefusal: () => { sessions.revoke(grantId); } });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "NOT_AUTHORIZED" });
      expect(await service().attach(request())).toEqual({ status: "refused", reason: "NOT_AUTHORIZED" });
    });

    it("refuses a grant revoked before the write", async () => {
      plantClone();
      await seedIncarnation();
      const svc = service({ beforeWrite: () => { sessions.revoke(grantId); } });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "NOT_AUTHORIZED" });
      expect(fs.existsSync(bindingFile())).toBe(false);
    });
  });

  describe("input trust boundary", () => {
    const hostile: readonly (readonly [string, () => unknown])[] = [
      ["null", () => null],
      ["an array", () => []],
      ["an unknown field", () => ({ ...request(), extra: 1 })],
      ["an inherited field", () => Object.assign(Object.create({ workspaceId: ws }) as object, { ...request(), workspaceId: undefined })],
      ["a non-string id", () => request({ workspaceId: 5 })],
      ["a malformed id", () => request({ incarnationId: "wi_nope" })],
      ["a relative root", () => request({ repoRoot: "clone" })],
      ["an accessor field", () => {
        const o = { ...request() } as Record<string, unknown>;
        Object.defineProperty(o, "credential", { enumerable: true, get: () => credential });
        return o;
      }],
      ["an own __proto__ key", () => JSON.parse(`{"__proto__":{"x":1},"credential":"c","workspaceId":"${ws}","incarnationId":"${inc}","repoRoot":"${repo}","expectedHistoryStoreId":"${hs}"}`)],
    ];
    for (const [name, build] of hostile) {
      it(`refuses ${name} before reading the store`, async () => {
        plantClone();
        await seedIncarnation();
        const before = snapshotHome();
        expect(await service().attach(build() as RepoLocalAttachInput)).toEqual({ status: "refused", reason: "INVALID_INPUT" });
        expect(snapshotHome()).toEqual(before);
      });
    }

    it("validates a copy: mutating the caller's object after the call starts changes nothing", async () => {
      plantClone();
      await seedIncarnation();
      const input = request();
      const svc = service({ afterClaims: () => { (input as { expectedHistoryStoreId: string }).expectedHistoryStoreId = generateTypedId("historyStore"); } });
      expect(await svc.attach(input)).toMatchObject({ status: "attached", historyStoreId: hs });
    });
  });

  describe("read-only validation", () => {
    it("does not write, create or quarantine anything, even for a corrupt incarnation", async () => {
      plantClone();
      const dir = path.join(home, "workspaces", ws, "incarnations", inc);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "metadata.json"), "{corrupt", { mode: 0o600 });
      const before = snapshotHome();
      expect(await service().validate(request())).toEqual({ status: "refused", reason: "INCARNATION_NOT_CONFIRMED" });
      expect(snapshotHome()).toEqual(before);
    });

    it("reports valid without writing a binding", async () => {
      plantClone();
      await seedIncarnation();
      const before = snapshotHome();
      expect(await service().validate(request())).toMatchObject({ status: "valid", historyBindingId: hb });
      expect(snapshotHome()).toEqual(before);
    });
  });

  describe("existing bindings", () => {
    const writeBinding = (over: Record<string, unknown>, at = bindingFile()): void => {
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, JSON.stringify({
        schemaVersion: 1, generation: 1,
        data: { schemaVersion: 1, workspaceId: ws, historyBindingId: hb, historyStoreId: hs, storage: "repo-local", provider: { ...PROVIDER }, ...over },
      }), { mode: 0o600 });
    };
    it("refuses a binding that maps another store", async () => {
      plantClone();
      await seedIncarnation();
      await service().attach(request());
      const record = JSON.parse(fs.readFileSync(bindingFile(), "utf8")) as { data: Record<string, unknown> };
      record.data["historyStoreId"] = generateTypedId("historyStore");
      fs.writeFileSync(bindingFile(), JSON.stringify(record));
      expect(await service().attach(request())).toEqual({ status: "refused", reason: "BINDING_CONFLICT" });
    });
    it("fails closed on a quarantined binding and a binding whose ids do not match its key", async () => {
      plantClone();
      await seedIncarnation();
      writeBinding({ historyBindingId: generateTypedId("historyBinding") });
      expect(await service().attach(request())).toEqual({ status: "refused", reason: "BINDING_QUARANTINED" });
      expect(fs.existsSync(bindingFile())).toBe(true);
    });
  });

  describe("races", () => {
    it("converges two identical attaches deterministically", async () => {
      plantClone();
      await seedIncarnation();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let reached: () => void = () => undefined;
      const atWrite = new Promise<void>((resolve) => { reached = resolve; });
      const slow = service({ beforeWrite: async () => { reached(); await gate; } });
      const first = slow.attach(request());
      await atWrite;
      expect(await service().attach(request())).toMatchObject({ status: "attached" });
      release();
      expect(await first).toMatchObject({ status: "already-attached" });
    });

    it("refuses when the store changes between validation and write", async () => {
      plantClone();
      await seedIncarnation();
      const svc = service({ beforeWrite: () => { fs.writeFileSync(path.join(provider(), "data.bin"), "tampered"); } });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "STORE_CHANGED" });
    });

    it("refuses when the incarnation leaves confirmed between validation and write", async () => {
      plantClone();
      await seedIncarnation();
      const records = createIncarnationRecords({ root: home });
      const svc = service({
        beforeWrite: async () => {
          const got = await records.get(ws, inc);
          if (got.status !== "ok") throw new Error("seed missing");
          await records.transition(ws, inc, "replaced", { expectedGeneration: got.generation, reason: "swap" });
        },
      });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "INCARNATION_CHANGED" });
    });

    it("does not report attached when the store changes after the write, and leaves the inert record", async () => {
      plantClone();
      await seedIncarnation();
      const svc = service({ afterWrite: () => { fs.writeFileSync(path.join(provider(), "data.bin"), "tampered"); } });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "STORE_CHANGED" });
      expect(fs.existsSync(bindingFile())).toBe(true);
    });

    it("does not report attached when the incarnation leaves confirmed after the write", async () => {
      plantClone();
      await seedIncarnation();
      const records = createIncarnationRecords({ root: home });
      const svc = service({
        afterWrite: async () => {
          const got = await records.get(ws, inc);
          if (got.status !== "ok") throw new Error("seed missing");
          await records.transition(ws, inc, "suspect", { expectedGeneration: got.generation, reason: "weak" });
        },
      });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "INCARNATION_CHANGED" });
    });

    it("refuses when the manifest is swapped between validation and write", async () => {
      plantClone();
      await seedIncarnation();
      const svc = service({
        beforeWrite: () => {
          fs.writeFileSync(path.join(repo, ".graft", "manifest.json"), JSON.stringify(manifestOf({ historyStoreId: generateTypedId("historyStore") })));
        },
      });
      expect(await svc.attach(request())).toEqual({ status: "refused", reason: "STORE_CHANGED" });
    });
  });
});
