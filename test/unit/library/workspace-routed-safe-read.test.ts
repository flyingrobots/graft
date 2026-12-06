import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import {
  WorkspaceRootBindings,
  isWorkspaceRoutedReceipt,
  safeReadThroughWorkspaceView,
  type WorkspaceRoutedSafeReadDeps,
} from "../../../src/daemon/workspace-routed-safe-read.js";
import { ReceiptIssuer } from "../../../src/daemon/receipt-envelope.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createIncarnationRecords, type IncarnationRecord, type IncarnationStatus } from "../../../src/mcp/incarnation-records.js";
import { createWorkspaceRecordRegistry, type WorkspaceMetadata } from "../../../src/mcp/workspace-record-registry.js";
import { OpenedResourceTable, type BeneathRootOpener } from "../../../src/operations/opened-resource.js";

const codec = new CanonicalJsonCodec();
const supported = process.platform === "linux" || process.platform === "darwin";
const sha = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const NOW = "2026-12-06T00:00:00.000Z";
const WHOLE = { root: "", include: ["**"], exclude: [] };

let scratch: string;
let home: string;
let serverDir: string;
let sdkDir: string;
let siblingDir: string;
const held: HeldDirectory[] = [];

function metadata(workspaceId: string, incarnationId: string, name: string): WorkspaceMetadata {
  return {
    schemaVersion: 1, workspaceId, displayName: name, canonicalRoot: `/work/${name}`, sanitizedRemotes: [],
    incarnationId, historyBindingIds: [], storage: { registry: "graft-managed", cache: "graft-managed" },
    createdAt: NOW, lastObservedAt: NOW, retention: { cachePolicy: "derived-content", workspaceBudgetBytes: 1, ttlDays: 1 },
  };
}

function incarnation(workspaceId: string, incarnationId: string, status: IncarnationStatus): IncarnationRecord {
  return {
    schemaVersion: 1, workspaceId, incarnationId, incarnationStatus: status,
    evidence: { canonicalRoot: "/work/x" }, createdAt: NOW, updatedAt: NOW,
  };
}

/** Everything a daemon holds in memory; `home` is the durable record store shared across "restarts". */
function build(options: { readonly nextId?: () => string } = {}) {
  let n = 0;
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const opened = new OpenedResourceTable({ next: (kind) => options.nextId?.() ?? `${kind}_${String(++n)}` });
  const issuer = new ReceiptIssuer({ sessions, views, opened, runtime: "daemon" });
  const workspaces = createWorkspaceRecordRegistry({ root: home });
  const incarnations = createIncarnationRecords({ root: home });
  const bindings = new WorkspaceRootBindings(sessions, opened);
  const deps: WorkspaceRoutedSafeReadDeps = { sessions, views, opened, issuer, workspaces, incarnations, bindings };
  return { sessions, capabilities, views, opened, workspaces, incarnations, bindings, deps };
}
type Daemon = ReturnType<typeof build>;

async function holdDir(d: Daemon, holder: string, dir: string, wrap?: (real: BeneathRootOpener) => BeneathRootOpener) {
  const directory = await openRootDirectory(dir);
  held.push(directory);
  return d.opened.openRoot(holder, wrap === undefined ? directory.opener : wrap(directory.opener));
}

interface Registered { readonly ws: string; readonly wi: string; readonly viewId: string }

async function register(d: Daemon, name: string, status: IncarnationStatus = "confirmed", scope: unknown = WHOLE): Promise<Registered> {
  const ws = generateTypedId("workspace");
  const wi = generateTypedId("incarnation");
  await d.workspaces.create(metadata(ws, wi, name));
  await d.incarnations.create(incarnation(ws, wi, status));
  return { ws, wi, viewId: d.views.define(ws, scope) };
}

function allow(d: Daemon, grantId: string, viewIds: string[]): void {
  d.capabilities.attach(grantId, { capability: "workspace-read", resource: { kind: "view", ids: viewIds }, actions: ["status"] });
}

const req = (credential: string, viewId: string, path: string, operationId = "op_1") => ({ credential, viewId, path, operationId });

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g33-")));
  home = join(scratch, "home");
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

describe.skipIf(!supported)("workspace-routed safe_read", () => {
  it("reads two workspaces in one multi-root session with a full scoped receipt each, and leaves no .graft", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir, sdkDir], ttlMs: 1000 });
    const server = await register(d, "server");
    const sdk = await register(d, "sdk");
    allow(d, grant.grantId, [server.viewId, sdk.viewId]);
    d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    d.bindings.bind(grant.grantId, sdk.ws, (await holdDir(d, grant.grantId, sdkDir)).rootId, sdkDir);

    const a = await safeReadThroughWorkspaceView(d.deps, req(grant.credential, server.viewId, "src/a.ts", "op_a"), { codec });
    const b = await safeReadThroughWorkspaceView(d.deps, req(grant.credential, sdk.viewId, "src/b.ts", "op_b"), { codec });
    if (!a.ok || !b.ok) throw new Error("expected both reads to be allowed");

    expect(a.result.read.content).toBe("export const a = 1;\n");
    expect(a.result.basis?.digest).toBe(sha("export const a = 1;\n"));
    expect(b.result.read.content).toBe("export const b = 2;\n");
    expect(a.receipt.resourceScope).toEqual({ kind: "workspace-view", workspaceId: server.ws, workspaceViewId: server.viewId });
    expect(a.receipt.workspace).toEqual({ id: server.ws, root: null, rootDisclosure: "redacted" });
    expect(a.receipt.workspaceView).toEqual({ id: server.viewId, root: serverDir });
    expect(b.receipt.workspaceView).toEqual({ id: sdk.viewId, root: sdkDir });
    expect(a.receipt.incarnation).toEqual({ id: server.wi, status: "confirmed" });
    expect(b.receipt.incarnation).toEqual({ id: sdk.wi, status: "confirmed" });
    expect(a.receipt.policy).toEqual({ decision: "allowed", rule: "workspace-routed-safe-read", grantId: grant.grantId });
    expect(a.receipt.visibilityContext?.grantId).toBe(grant.grantId);
    expect(a.receipt.operationId).toBe("op_a");
    expect(isWorkspaceRoutedReceipt(a.receipt)).toBe(true);
    for (const dir of [serverDir, sdkDir]) expect(existsSync(join(dir, ".graft"))).toBe(false);
    expect(JSON.stringify([a.receipt, a.result])).not.toContain(home);
    expect(JSON.stringify(a.receipt)).not.toContain(sdkDir);
  });

  it("refuses an unauthorized sibling: a view with no capability, an unbound workspace and another grant's workspace", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const other = d.sessions.issue({ roots: [siblingDir], ttlMs: 1000 });
    const server = await register(d, "server");
    const sibling = await register(d, "sibling");
    allow(d, grant.grantId, [server.viewId]);
    allow(d, other.grantId, [sibling.viewId]);
    d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    d.bindings.bind(other.grantId, sibling.ws, (await holdDir(d, other.grantId, siblingDir)).rootId, siblingDir);

    // No capability on the sibling view.
    expect(await safeReadThroughWorkspaceView(d.deps, req(grant.credential, sibling.viewId, "src/c.ts"), { codec }))
      .toEqual({ ok: false, reason: "not-granted" });
    // Capability on a view whose workspace this grant never bound.
    const loose = await register(d, "loose");
    allow(d, grant.grantId, [loose.viewId]);
    expect(await safeReadThroughWorkspaceView(d.deps, req(grant.credential, loose.viewId, "src/a.ts"), { codec }))
      .toEqual({ ok: false, reason: "not-granted" });
    // Unknown view id.
    expect(await safeReadThroughWorkspaceView(d.deps, req(grant.credential, "wv_unknown", "src/a.ts"), { codec }))
      .toEqual({ ok: false, reason: "not-granted" });
  });

  it("keeps one binding per grant when two grants bind the same workspace", async () => {
    const d = build();
    const one = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const two = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(d, "server");
    for (const grant of [one, two]) {
      allow(d, grant.grantId, [server.viewId]);
      d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    }
    for (const grant of [one, two]) {
      expect((await safeReadThroughWorkspaceView(d.deps, req(grant.credential, server.viewId, "src/a.ts"), { codec })).ok).toBe(true);
    }
  });

  it("cannot bind a root the grant does not hold or a grant root it was not issued", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const other = d.sessions.issue({ roots: [siblingDir], ttlMs: 1000 });
    const server = await register(d, "server");
    const foreign = await holdDir(d, other.grantId, siblingDir);
    const mine = await holdDir(d, grant.grantId, serverDir);
    expect(() => { d.bindings.bind(grant.grantId, server.ws, foreign.rootId, serverDir); }).toThrow();
    expect(() => { d.bindings.bind(grant.grantId, server.ws, mine.rootId, siblingDir); }).toThrow();
    expect(() => { d.bindings.bind(grant.grantId, "not-a-workspace-id", mine.rootId, serverDir); }).toThrow();
  });

  it("refuses unknown and revoked credentials", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(d, "server");
    allow(d, grant.grantId, [server.viewId]);
    d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    expect(await safeReadThroughWorkspaceView(d.deps, req("nope", server.viewId, "src/a.ts"), { codec })).toEqual({ ok: false, reason: "unknown" });
    d.sessions.revoke(grant.grantId);
    expect(await safeReadThroughWorkspaceView(d.deps, req(grant.credential, server.viewId, "src/a.ts"), { codec })).toEqual({ ok: false, reason: "revoked" });
  });

  it("refuses a path outside the view scope and any view the scope algebra cannot prove", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const docs = await register(d, "server", "confirmed", { root: "src/", include: ["**"], exclude: [] });
    const globbed = await register(d, "globbed", "confirmed", { root: "", include: ["**/*.ts"], exclude: [] });
    writeFileSync(join(serverDir, "README.md"), "# readme\n");
    allow(d, grant.grantId, [docs.viewId, globbed.viewId]);
    const rootId = (await holdDir(d, grant.grantId, serverDir)).rootId;
    d.bindings.bind(grant.grantId, docs.ws, rootId, serverDir);
    d.bindings.bind(grant.grantId, globbed.ws, rootId, serverDir);

    const inside = await safeReadThroughWorkspaceView(d.deps, req(grant.credential, docs.viewId, "src/a.ts"), { codec });
    expect(inside.ok).toBe(true);
    expect(await safeReadThroughWorkspaceView(d.deps, req(grant.credential, docs.viewId, "README.md"), { codec }))
      .toEqual({ ok: false, reason: "not-granted" });
    expect(await safeReadThroughWorkspaceView(d.deps, req(grant.credential, docs.viewId, "../sibling/src/c.ts"), { codec }))
      .toEqual({ ok: false, reason: "not-granted" });
    expect(await safeReadThroughWorkspaceView(d.deps, req(grant.credential, globbed.viewId, "src/a.ts"), { codec }))
      .toEqual({ ok: false, reason: "not-granted" });
  });

  describe("incarnation", () => {
    async function one(status: IncarnationStatus) {
      const d = build();
      const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
      const server = await register(d, "server", status);
      allow(d, grant.grantId, [server.viewId]);
      d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
      return { d, grant, server, read: () => safeReadThroughWorkspaceView(d.deps, req(grant.credential, server.viewId, "src/a.ts"), { codec }) };
    }

    it("refuses a replaced incarnation before reading", async () => {
      const { read } = await one("replaced");
      expect(await read()).toEqual({ ok: false, reason: "workspace-replaced" });
    });

    it("serves a suspect or unknown incarnation as an ephemeral read and says so in the receipt", async () => {
      for (const status of ["suspect", "unknown"] as const) {
        const { read, server } = await one(status);
        const outcome = await read();
        if (!outcome.ok) throw new Error("expected an ephemeral read");
        expect(outcome.receipt.incarnation).toEqual({ id: server.wi, status });
      }
    });

    it("fails closed when the incarnation record is quarantined", async () => {
      const { d, server, read } = await one("confirmed");
      expect((await read()).ok).toBe(true);
      expect((await d.incarnations.quarantine(server.ws, server.wi, "test")).status).toBe("quarantined");
      expect(await read()).toEqual({ ok: false, reason: "incarnation-unavailable" });
    });

    it("fails closed when the workspace record is quarantined or never registered", async () => {
      const { d, server, read } = await one("confirmed");
      expect((await d.workspaces.quarantine(server.ws, "test")).status).toBe("quarantined");
      expect(await read()).toEqual({ ok: false, reason: "workspace-unavailable" });
      const bare = build();
      const grant = bare.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
      const ws = generateTypedId("workspace");
      const viewId = bare.views.define(ws, WHOLE);
      allow(bare, grant.grantId, [viewId]);
      bare.bindings.bind(grant.grantId, ws, (await holdDir(bare, grant.grantId, serverDir)).rootId, serverDir);
      expect(await safeReadThroughWorkspaceView(bare.deps, req(grant.credential, viewId, "src/a.ts"), { codec }))
        .toEqual({ ok: false, reason: "workspace-unavailable" });
    });

    it("fails closed when the workspace record is corrupt", async () => {
      const { server, read } = await one("confirmed");
      writeFileSync(join(home, "workspaces", server.ws, "metadata.json"), "{ not json");
      expect(await read()).toEqual({ ok: false, reason: "workspace-unavailable" });
    });

    it("returns no result when the incarnation stops being current during the read", async () => {
      const d = build();
      const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
      const server = await register(d, "server");
      allow(d, grant.grantId, [server.viewId]);
      const root = await holdDir(d, grant.grantId, serverDir, (real) => ({
        async openBeneath(path) {
          const current = await d.incarnations.get(server.ws, server.wi);
          if (current.status !== "ok") throw new Error("setup");
          await d.incarnations.transition(server.ws, server.wi, "suspect", { expectedGeneration: current.generation, reason: "mid-read" });
          return real.openBeneath(path);
        },
      }));
      d.bindings.bind(grant.grantId, server.ws, root.rootId, serverDir);
      const outcome = await safeReadThroughWorkspaceView(d.deps, req(grant.credential, server.viewId, "src/a.ts"), { codec });
      expect(outcome).toEqual({ ok: false, reason: "incarnation-changed" });
      expect(JSON.stringify(outcome)).not.toContain("export const a");
    });
  });

  it("concurrency: reads racing a writer match one version, and reads racing a replacement never succeed after it", async () => {
    const versions = Array.from({ length: 4 }, (_, i) => `export const v = ${String(i)};\n`.padEnd(2048, "/"));
    const file = join(serverDir, "src", "race.ts");
    writeFileSync(file, versions[0]!);
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(d, "server");
    allow(d, grant.grantId, [server.viewId]);
    d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    const read = () => safeReadThroughWorkspaceView(d.deps, req(grant.credential, server.viewId, "src/race.ts"), { codec });

    const race = { stop: false };
    const writer = (async () => {
      let i = 0;
      while (!race.stop) {
        writeFileSync(join(serverDir, "src", "race.tmp"), versions[++i % versions.length]!);
        renameSync(join(serverDir, "src", "race.tmp"), file);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const outcomes = await Promise.all(Array.from({ length: 60 }, read));
    race.stop = true;
    await writer;
    const digests = new Map(versions.map((v) => [sha(v), v]));
    for (const outcome of outcomes) {
      if (!outcome.ok) throw new Error("the grant holds throughout");
      if (outcome.result.read.projection === "error") continue;
      const digest = outcome.result.basis?.digest ?? "";
      expect(digests.has(digest)).toBe(true);
      expect(outcome.result.read.content).toBe(digests.get(digest));
    }
    expect(outcomes.some((o) => o.ok && o.result.basis !== null)).toBe(true);
    expect(readdirSync(serverDir).includes(".graft")).toBe(false);

    // Reads in flight while the incarnation is replaced: each is a clean read of the old
    // incarnation or a refusal. Nothing reads as the old incarnation afterwards.
    const current = await d.incarnations.get(server.ws, server.wi);
    if (current.status !== "ok") throw new Error("setup");
    const during = Promise.all(Array.from({ length: 30 }, read));
    await d.incarnations.transition(server.ws, server.wi, "replaced", { expectedGeneration: current.generation, reason: "replaced" });
    for (const outcome of await during) {
      if (outcome.ok) expect(outcome.receipt.incarnation).toEqual({ id: server.wi, status: "confirmed" });
      else expect(["workspace-replaced", "incarnation-changed"]).toContain(outcome.reason);
    }
    for (const outcome of await Promise.all(Array.from({ length: 10 }, read))) {
      expect(outcome).toEqual({ ok: false, reason: "workspace-replaced" });
    }
  });

  it("restart: fresh registries over the same records reproduce workspace, view and incarnation ids and the old credential is refused", async () => {
    const first = build();
    const grant = first.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(first, "server");
    allow(first, grant.grantId, [server.viewId]);
    first.bindings.bind(grant.grantId, server.ws, (await holdDir(first, grant.grantId, serverDir)).rootId, serverDir);
    const before = await safeReadThroughWorkspaceView(first.deps, req(grant.credential, server.viewId, "src/a.ts"), { codec });
    if (!before.ok) throw new Error("expected a read");

    const second = build();
    expect(await safeReadThroughWorkspaceView(second.deps, req(grant.credential, server.viewId, "src/a.ts"), { codec }))
      .toEqual({ ok: false, reason: "unknown" });
    // The host redefines the view and issues a new grant; the persisted records are the same.
    expect(second.views.define(server.ws, WHOLE)).toBe(server.viewId);
    const grant2 = second.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    allow(second, grant2.grantId, [server.viewId]);
    // Bindings are not persisted: until the host binds again nothing reads.
    expect(await safeReadThroughWorkspaceView(second.deps, req(grant2.credential, server.viewId, "src/a.ts"), { codec }))
      .toEqual({ ok: false, reason: "not-granted" });
    second.bindings.bind(grant2.grantId, server.ws, (await holdDir(second, grant2.grantId, serverDir)).rootId, serverDir);
    const after = await safeReadThroughWorkspaceView(second.deps, req(grant2.credential, server.viewId, "src/a.ts"), { codec });
    if (!after.ok) throw new Error("expected a read after restart");
    expect(after.receipt.resourceScope).toEqual(before.receipt.resourceScope);
    expect(after.receipt.incarnation).toEqual(before.receipt.incarnation);
    expect(after.receipt.receiptId).not.toBe(before.receipt.receiptId);
  });

  it("returns a receipted refusal for a symlink escaping the root without leaking the target", async () => {
    const { symlinkSync } = await import("node:fs");
    writeFileSync(join(siblingDir, "secret.txt"), "SECRET");
    symlinkSync(join(siblingDir, "secret.txt"), join(serverDir, "src", "link.ts"));
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(d, "server");
    allow(d, grant.grantId, [server.viewId]);
    d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    const outcome = await safeReadThroughWorkspaceView(d.deps, req(grant.credential, server.viewId, "src/link.ts"), { codec });
    if (!outcome.ok) throw new Error("expected an allowed, receipted refusal");
    expect(outcome.result.read.projection).toBe("refused");
    expect(outcome.result.basis).toBeNull();
    expect(JSON.stringify(outcome)).not.toContain("SECRET");
  });
});

describe("workspace-routed receipt shape", () => {
  const valid = {
    schemaVersion: 1, receiptId: "rct_abc", operationId: "op",
    resourceScope: { kind: "workspace-view", workspaceId: "ws_a", workspaceViewId: "wv_a" },
    workspace: { id: "ws_a", root: null, rootDisclosure: "redacted" },
    workspaceView: { id: "wv_a", root: "/r" },
    incarnation: { id: "wi_a", status: "confirmed" },
    visibilityContext: { grantId: "g", grantEpoch: 1, scopeDigest: "sha256:x", policyDigest: "sha256:y" },
    policy: { decision: "allowed", rule: "workspace-routed-safe-read", grantId: "g" },
    runtime: "daemon", redaction: "host-paths-redacted", resolution: { kind: "workspace-view" },
  };

  it("accepts the exact shape", () => {
    expect(isWorkspaceRoutedReceipt(valid)).toBe(true);
  });

  it("rejects unknown fields at every level and non-string ids", () => {
    const bad: unknown[] = [
      { ...valid, extra: 1 },
      { ...valid, incarnation: { ...valid.incarnation, extra: 1 } },
      { ...valid, workspace: { ...valid.workspace, extra: 1 } },
      { ...valid, resourceScope: { ...valid.resourceScope, extra: 1 } },
      { ...valid, policy: { ...valid.policy, extra: 1 } },
      { ...valid, visibilityContext: { ...valid.visibilityContext, extra: 1 } },
      { ...valid, receiptId: 7 },
      { ...valid, operationId: 7 },
      { ...valid, incarnation: { id: 7, status: "confirmed" } },
      { ...valid, incarnation: { id: "wi_a", status: "ancient" } },
      { ...valid, incarnation: null },
      { ...valid, resourceScope: { ...valid.resourceScope, workspaceId: 7 } },
      { ...valid, workspace: { ...valid.workspace, id: 7 } },
      { ...valid, workspaceView: { id: 7, root: "/r" } },
      { ...valid, policy: { ...valid.policy, grantId: 7 } },
      { ...valid, visibilityContext: { ...valid.visibilityContext, grantId: 7 } },
      null, "receipt", [],
    ];
    for (const value of bad) expect(isWorkspaceRoutedReceipt(value)).toBe(false);
  });
});
