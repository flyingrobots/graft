import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalJsonCodec } from "../../../src/adapters/canonical-json.js";
import { openRootDirectory, type HeldDirectory } from "../../../src/adapters/beneath-root-opener.js";
import {
  WorkspaceRootBindings,
  isWorkspaceRoutedReceipt,
  type WorkspaceRoutedSafeReadDeps,
} from "../../../src/daemon/workspace-routed-safe-read.js";
import { mapThroughWorkspaceView } from "../../../src/daemon/workspace-routed-map.js";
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

const req = (credential: string, viewId: string, directory: string, operationId = "op_1") => ({ credential, viewId, directory, operationId });
const map = (d: Daemon, credential: string, viewId: string, directory: string, operationId?: string) =>
  mapThroughWorkspaceView(d.deps, req(credential, viewId, directory, operationId), { codec });

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g37d-")));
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

async function setup(status: IncarnationStatus = "confirmed", scope: unknown = WHOLE, wrap?: (real: BeneathRootOpener) => BeneathRootOpener) {
  const d = build();
  const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
  const server = await register(d, "server", status, scope);
  allow(d, grant.grantId, [server.viewId]);
  d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir, wrap)).rootId, serverDir);
  return { d, grant, server, run: (directory = "src") => map(d, grant.credential, server.viewId, directory) };
}

describe.skipIf(!supported)("workspace-routed graft_map", () => {
  it("maps two workspaces in one multi-root session with a scoped receipt each, and leaves no .graft", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir, sdkDir], ttlMs: 1000 });
    const server = await register(d, "server");
    const sdk = await register(d, "sdk");
    allow(d, grant.grantId, [server.viewId, sdk.viewId]);
    d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    d.bindings.bind(grant.grantId, sdk.ws, (await holdDir(d, grant.grantId, sdkDir)).rootId, sdkDir);

    const a = await map(d, grant.credential, server.viewId, "", "op_a");
    const b = await map(d, grant.credential, sdk.viewId, "src", "op_b");
    if (!a.ok || !b.ok) throw new Error("expected both maps to be allowed");
    expect(a.result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(b.result.files.map((f) => f.path)).toEqual(["src/b.ts"]);
    expect(a.result.source).toBe("current-snapshot");
    expect(a.receipt.resourceScope).toEqual({ kind: "workspace-view", workspaceId: server.ws, workspaceViewId: server.viewId });
    expect(b.receipt.incarnation).toEqual({ id: sdk.wi, status: "confirmed" });
    expect(a.receipt.policy).toEqual({ decision: "allowed", rule: "workspace-routed-map", grantId: grant.grantId });
    expect(a.receipt.operationId).toBe("op_a");
    expect(isWorkspaceRoutedReceipt(a.receipt)).toBe(true);
    expect(a.result.watermark).not.toBe(b.result.watermark);
    for (const dir of [serverDir, sdkDir]) expect(existsSync(join(dir, ".graft"))).toBe(false);
    expect(JSON.stringify([a, b])).not.toContain(home);
    expect(JSON.stringify(a)).not.toContain(sdkDir);
  });

  it("refuses an unauthorized sibling, an unbound workspace, an unknown view and bad credentials", async () => {
    const { d, grant } = await setup();
    const sibling = await register(d, "sibling");
    expect(await map(d, grant.credential, sibling.viewId, "src")).toEqual({ ok: false, reason: "not-granted" });
    const loose = await register(d, "loose");
    allow(d, grant.grantId, [loose.viewId]);
    expect(await map(d, grant.credential, loose.viewId, "src")).toEqual({ ok: false, reason: "not-granted" });
    expect(await map(d, grant.credential, "wv_unknown", "src")).toEqual({ ok: false, reason: "not-granted" });
    expect(await map(d, "nope", loose.viewId, "src")).toEqual({ ok: false, reason: "unknown" });
    d.sessions.revoke(grant.grantId);
    expect(await map(d, grant.credential, loose.viewId, "src")).toEqual({ ok: false, reason: "revoked" });
  });

  it("refuses a directory outside the view scope and a view the algebra cannot prove", async () => {
    mkdirSync(join(serverDir, "docs"));
    writeFileSync(join(serverDir, "docs", "d.md"), "# d\n");
    const narrow = await setup("confirmed", { root: "src/", include: ["**"], exclude: [] });
    expect((await narrow.run("src")).ok).toBe(true);
    expect(await narrow.run("docs")).toEqual({ ok: false, reason: "not-granted" });
    expect(await narrow.run("")).toEqual({ ok: false, reason: "not-granted" });
    expect(await narrow.run("../sibling/src")).toEqual({ ok: false, reason: "not-granted" });
    const globbed = await setup("confirmed", { root: "", include: ["**/*.ts"], exclude: [] });
    expect(await globbed.run("src")).toEqual({ ok: false, reason: "not-granted" });
    const excluded = await setup("confirmed", { root: "", include: ["**"], exclude: ["src/secret/**"] });
    expect(await excluded.run("src")).toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses before listing anything when the incarnation is replaced, quarantined or the workspace is unavailable", async () => {
    let listed = 0;
    const counting = (real: BeneathRootOpener): BeneathRootOpener => ({
      openBeneath: (p) => real.openBeneath(p),
      listBeneath: (p) => { listed += 1; return real.listBeneath!(p); },
    });
    const replaced = await setup("replaced", WHOLE, counting);
    expect(await replaced.run()).toEqual({ ok: false, reason: "workspace-replaced" });
    const q = await setup("confirmed", WHOLE, counting);
    expect((await q.d.incarnations.quarantine(q.server.ws, q.server.wi, "test")).status).toBe("quarantined");
    expect(await q.run()).toEqual({ ok: false, reason: "incarnation-unavailable" });
    const w = await setup("confirmed", WHOLE, counting);
    expect((await w.d.workspaces.quarantine(w.server.ws, "test")).status).toBe("quarantined");
    expect(await w.run()).toEqual({ ok: false, reason: "workspace-unavailable" });
    expect(listed).toBe(0);
  });

  it("serves a suspect incarnation and says so", async () => {
    const { run, server } = await setup("suspect");
    const outcome = await run();
    if (!outcome.ok) throw new Error("expected a map");
    expect(outcome.receipt.incarnation).toEqual({ id: server.wi, status: "suspect" });
  });

  it("returns no result when the incarnation stops being current during the walk", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(d, "server");
    allow(d, grant.grantId, [server.viewId]);
    const root = await holdDir(d, grant.grantId, serverDir, (real) => ({
      openBeneath: (p) => real.openBeneath(p),
      async listBeneath(p) {
        const current = await d.incarnations.get(server.ws, server.wi);
        if (current.status !== "ok") throw new Error("setup");
        if (current.data.incarnationStatus === "confirmed") {
          await d.incarnations.transition(server.ws, server.wi, "suspect", { expectedGeneration: current.generation, reason: "mid-map" });
        }
        return real.listBeneath!(p);
      },
    }));
    d.bindings.bind(grant.grantId, server.ws, root.rootId, serverDir);
    const outcome = await map(d, grant.credential, server.viewId, "src");
    expect(outcome).toEqual({ ok: false, reason: "incarnation-changed" });
    expect(JSON.stringify(outcome)).not.toContain("export const a");
  });

  it("concurrency: maps in flight while the incarnation is replaced are clean or refused, and none succeed afterwards", async () => {
    const { d, server, run } = await setup();
    const current = await d.incarnations.get(server.ws, server.wi);
    if (current.status !== "ok") throw new Error("setup");
    const during = Promise.all(Array.from({ length: 20 }, () => run()));
    await d.incarnations.transition(server.ws, server.wi, "replaced", { expectedGeneration: current.generation, reason: "replaced" });
    for (const outcome of await during) {
      if (outcome.ok) expect(outcome.receipt.incarnation).toEqual({ id: server.wi, status: "confirmed" });
      else expect(["workspace-replaced", "incarnation-changed"]).toContain(outcome.reason);
    }
    for (const outcome of await Promise.all(Array.from({ length: 5 }, () => run()))) {
      expect(outcome).toEqual({ ok: false, reason: "workspace-replaced" });
    }
  });

  it("restart: a fresh daemon over the same records maps again after rebinding, with the same watermark", async () => {
    const first = build();
    const grant = first.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(first, "server");
    allow(first, grant.grantId, [server.viewId]);
    first.bindings.bind(grant.grantId, server.ws, (await holdDir(first, grant.grantId, serverDir)).rootId, serverDir);
    const before = await map(first, grant.credential, server.viewId, "src");
    if (!before.ok) throw new Error("expected a map");

    const second = build();
    expect(await map(second, grant.credential, server.viewId, "src")).toEqual({ ok: false, reason: "unknown" });
    expect(second.views.define(server.ws, WHOLE)).toBe(server.viewId);
    const grant2 = second.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    allow(second, grant2.grantId, [server.viewId]);
    expect(await map(second, grant2.credential, server.viewId, "src")).toEqual({ ok: false, reason: "not-granted" });
    second.bindings.bind(grant2.grantId, server.ws, (await holdDir(second, grant2.grantId, serverDir)).rootId, serverDir);
    const after = await map(second, grant2.credential, server.viewId, "src");
    if (!after.ok) throw new Error("expected a map after restart");
    expect(after.result.watermark).toBe(before.result.watermark);
    expect(after.receipt.incarnation).toEqual(before.receipt.incarnation);
    expect(after.receipt.receiptId).not.toBe(before.receipt.receiptId);
  });
});
