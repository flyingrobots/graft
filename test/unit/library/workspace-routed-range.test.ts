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
import { readRangeThroughWorkspaceView } from "../../../src/daemon/workspace-routed-range.js";
import { ReceiptIssuer } from "../../../src/daemon/receipt-envelope.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { WorkspaceViewRegistry } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createIncarnationRecords, type IncarnationRecord, type IncarnationStatus } from "../../../src/mcp/incarnation-records.js";
import { createWorkspaceRecordRegistry, type WorkspaceMetadata } from "../../../src/mcp/workspace-record-registry.js";
import { OpenedResourceTable, type BeneathRootOpener } from "../../../src/operations/opened-resource.js";
import { isOpenedRootRangeResult } from "../../../src/operations/opened-root-range.js";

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

const range = (d: Daemon, credential: string, viewId: string, path: string, operationId = "op_1") =>
  readRangeThroughWorkspaceView(d.deps, { credential, viewId, path, start: 1, end: 2, operationId }, { codec });

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g35d-")));
  home = join(scratch, "home");
  serverDir = join(scratch, "server");
  sdkDir = join(scratch, "sdk");
  siblingDir = join(scratch, "sibling");
  for (const dir of [serverDir, sdkDir, siblingDir]) mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(serverDir, "src", "a.ts"), "export const a = 1;\nexport function fa(): void {}\n");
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
  return { d, grant, server, run: (path = "src/a.ts") => range(d, grant.credential, server.viewId, path) };
}

describe.skipIf(!supported)("workspace-routed read_range", () => {
  it("reads ranges in two workspaces under one multi-root session with a scoped receipt each, and leaves no .graft", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir, sdkDir], ttlMs: 1000 });
    const server = await register(d, "server");
    const sdk = await register(d, "sdk");
    allow(d, grant.grantId, [server.viewId, sdk.viewId]);
    d.bindings.bind(grant.grantId, server.ws, (await holdDir(d, grant.grantId, serverDir)).rootId, serverDir);
    d.bindings.bind(grant.grantId, sdk.ws, (await holdDir(d, grant.grantId, sdkDir)).rootId, sdkDir);

    const a = await range(d, grant.credential, server.viewId, "src/a.ts", "op_a");
    const b = await range(d, grant.credential, sdk.viewId, "src/b.ts", "op_b");
    if (!a.ok || !b.ok) throw new Error("expected both ranges to be allowed");
    expect(a.result.content).toBe("export const a = 1;\nexport function fa(): void {}");
    expect(b.result.content).toBe("export const b = 2;\n");
    expect(a.receipt.resourceScope).toEqual({ kind: "workspace-view", workspaceId: server.ws, workspaceViewId: server.viewId });
    expect(b.receipt.incarnation).toEqual({ id: sdk.wi, status: "confirmed" });
    expect(a.receipt.policy).toEqual({ decision: "allowed", rule: "workspace-routed-range", grantId: grant.grantId });
    expect(isWorkspaceRoutedReceipt(a.receipt)).toBe(true);
    expect(isOpenedRootRangeResult(a.result)).toBe(true);
    for (const dir of [serverDir, sdkDir]) expect(existsSync(join(dir, ".graft"))).toBe(false);
    expect(JSON.stringify([a, b])).not.toContain(home);
    expect(JSON.stringify(a)).not.toContain(sdkDir);
  });

  it("refuses an unauthorized sibling, an unbound workspace, an unknown view and bad credentials", async () => {
    const { d, grant } = await setup();
    const sibling = await register(d, "sibling");
    expect(await range(d, grant.credential, sibling.viewId, "src/c.ts")).toEqual({ ok: false, reason: "not-granted" });
    const loose = await register(d, "loose");
    allow(d, grant.grantId, [loose.viewId]);
    expect(await range(d, grant.credential, loose.viewId, "src/a.ts")).toEqual({ ok: false, reason: "not-granted" });
    expect(await range(d, grant.credential, "wv_unknown", "src/a.ts")).toEqual({ ok: false, reason: "not-granted" });
    expect(await range(d, "nope", loose.viewId, "src/a.ts")).toEqual({ ok: false, reason: "unknown" });
    d.sessions.revoke(grant.grantId);
    expect(await range(d, grant.credential, loose.viewId, "src/a.ts")).toEqual({ ok: false, reason: "revoked" });
  });

  it("authorizes before revealing range validity and passes only a validated range to the read", async () => {
    const { d, grant, server } = await setup();
    const sibling = await register(d, "sibling");
    const bad = { credential: grant.credential, path: "src/a.ts", start: 0, end: 1, operationId: "op_bad" };
    expect(await readRangeThroughWorkspaceView(d.deps, { ...bad, viewId: sibling.viewId }, { codec })).toEqual({ ok: false, reason: "not-granted" });
    const outcome = await readRangeThroughWorkspaceView(d.deps, { ...bad, viewId: server.viewId }, { codec });
    if (!outcome.ok) throw new Error("expected an outcome");
    expect(outcome.result.projection).toBe("refused");
    expect(outcome.result.reason).toBe("INVALID_RANGE");
    expect(outcome.result.basis).toBeNull();
  });

  it("refuses a path outside the view scope and a view the algebra cannot prove", async () => {
    writeFileSync(join(serverDir, "top.ts"), "export const t = 1;\n");
    const narrow = await setup("confirmed", { root: "src/", include: ["**"], exclude: [] });
    expect((await narrow.run("src/a.ts")).ok).toBe(true);
    expect(await narrow.run("top.ts")).toEqual({ ok: false, reason: "not-granted" });
    expect(await narrow.run("../sibling/src/c.ts")).toEqual({ ok: false, reason: "not-granted" });
    const globbed = await setup("confirmed", { root: "", include: ["**/*.ts"], exclude: [] });
    expect(await globbed.run("src/a.ts")).toEqual({ ok: false, reason: "not-granted" });
    const excluded = await setup("confirmed", { root: "", include: ["**"], exclude: ["src/a.ts"] });
    expect(await excluded.run("src/a.ts")).toEqual({ ok: false, reason: "not-granted" });
  });

  it("refuses before reading when the incarnation is replaced, quarantined or the workspace is unavailable", async () => {
    let opened = 0;
    const counting = (real: BeneathRootOpener): BeneathRootOpener => ({
      openBeneath: (p) => { opened += 1; return real.openBeneath(p); },
    });
    const replaced = await setup("replaced", WHOLE, counting);
    expect(await replaced.run()).toEqual({ ok: false, reason: "workspace-replaced" });
    const q = await setup("confirmed", WHOLE, counting);
    expect((await q.d.incarnations.quarantine(q.server.ws, q.server.wi, "test")).status).toBe("quarantined");
    expect(await q.run()).toEqual({ ok: false, reason: "incarnation-unavailable" });
    const w = await setup("confirmed", WHOLE, counting);
    expect((await w.d.workspaces.quarantine(w.server.ws, "test")).status).toBe("quarantined");
    expect(await w.run()).toEqual({ ok: false, reason: "workspace-unavailable" });
    expect(opened).toBe(0);
  });

  it("returns an unstable result, not symbols, when the file is rewritten between observations", async () => {
    let opens = 0;
    const { run } = await setup("confirmed", WHOLE, (real) => ({
      async openBeneath(p) {
        const bytes = await real.openBeneath(p);
        if (++opens === 1) writeFileSync(join(serverDir, "src", "a.ts"), "export const z = 9;\n");
        return bytes;
      },
    }));
    const outcome = await run();
    if (!outcome.ok) throw new Error("expected an outcome");
    expect(outcome.result.projection).toBe("unstable");
    expect(outcome.result.content).toBe("");
    expect(outcome.result.basis).toBeNull();
  });

  it("returns no result when the incarnation stops being current during the read", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(d, "server");
    allow(d, grant.grantId, [server.viewId]);
    const root = await holdDir(d, grant.grantId, serverDir, (real) => ({
      async openBeneath(p) {
        const current = await d.incarnations.get(server.ws, server.wi);
        if (current.status !== "ok") throw new Error("setup");
        if (current.data.incarnationStatus === "confirmed") {
          await d.incarnations.transition(server.ws, server.wi, "suspect", { expectedGeneration: current.generation, reason: "mid-read" });
        }
        return real.openBeneath(p);
      },
    }));
    d.bindings.bind(grant.grantId, server.ws, root.rootId, serverDir);
    const outcome = await range(d, grant.credential, server.viewId, "src/a.ts");
    expect(outcome).toEqual({ ok: false, reason: "incarnation-changed" });
    expect(JSON.stringify(outcome)).not.toContain("export const a");
  });

  it("restart: a fresh daemon over the same records reads again after rebinding; the old credential is refused", async () => {
    const first = build();
    const grant = first.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    const server = await register(first, "server");
    allow(first, grant.grantId, [server.viewId]);
    first.bindings.bind(grant.grantId, server.ws, (await holdDir(first, grant.grantId, serverDir)).rootId, serverDir);
    const before = await range(first, grant.credential, server.viewId, "src/a.ts");
    if (!before.ok) throw new Error("expected a range");

    const second = build();
    expect(await range(second, grant.credential, server.viewId, "src/a.ts")).toEqual({ ok: false, reason: "unknown" });
    expect(second.views.define(server.ws, WHOLE)).toBe(server.viewId);
    const grant2 = second.sessions.issue({ roots: [serverDir], ttlMs: 1000 });
    allow(second, grant2.grantId, [server.viewId]);
    expect(await range(second, grant2.credential, server.viewId, "src/a.ts")).toEqual({ ok: false, reason: "not-granted" });
    second.bindings.bind(grant2.grantId, server.ws, (await holdDir(second, grant2.grantId, serverDir)).rootId, serverDir);
    const after = await range(second, grant2.credential, server.viewId, "src/a.ts");
    if (!after.ok) throw new Error("expected a range after restart");
    expect(after.result.basis).toEqual(before.result.basis);
    expect(after.result.content).toEqual(before.result.content);
    expect(after.receipt.receiptId).not.toBe(before.receipt.receiptId);
  });
});
