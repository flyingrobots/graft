import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, type VisibilityContext } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import {
  buildArtifactEnvelope,
  type ArtifactEnvelope,
  type ExpectedArtifactContext,
} from "../../../src/cache/artifact-envelope.js";
import { createIncarnationCache } from "../../../src/cache/incarnation-cache.js";
import { createIncarnationRecords, type IncarnationRecord } from "../../../src/mcp/incarnation-records.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

const WS = generateTypedId("workspace");
const INC_A = generateTypedId("incarnation");
const INC_B = generateTypedId("incarnation");
const NOW = "2026-12-06T00:00:00.000Z";
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1234, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;

function record(incarnationId: string, status: IncarnationRecord["incarnationStatus"] = "confirmed"): IncarnationRecord {
  return {
    schemaVersion: 1, workspaceId: WS, incarnationId, incarnationStatus: status,
    evidence: { canonicalRoot: "/work/graft" }, createdAt: NOW, updatedAt: NOW,
  };
}

function contexts() {
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const capabilities = new ResourceCapabilityStore(sessions);
  const views = new WorkspaceViewRegistry(sessions, capabilities);
  const docsView = views.define(WS, { root: "docs/", include: ["**/*"], exclude: [] });
  const srcView = views.define(WS, { root: "", include: ["**/*"], exclude: [] });
  const open = (viewId: string): VisibilityContext => {
    const g = sessions.issue({ roots: ["/repo"], ttlMs: 1000 });
    capabilities.attach(g.grantId, { capability: "workspace-read", resource: { kind: "view", ids: [viewId] }, actions: ["status"] });
    const r = views.open(g.credential, viewId);
    if (!r.ok) throw new Error("open failed");
    return r.visibilityContext;
  };
  return { docsView, srcView, docsContext: open(docsView), srcContext: open(srcView) };
}

function expected(viewId: string, visibilityContext: VisibilityContext, incarnationId: string): ExpectedArtifactContext {
  return { workspaceId: WS, incarnationId, workspaceViewId: viewId, visibilityContext, transform: TRANSFORM };
}

function envelopeFor(ctx: ExpectedArtifactContext, file = "docs/a.md"): ArtifactEnvelope {
  return buildArtifactEnvelope({
    workspaceId: ctx.workspaceId, incarnationId: ctx.incarnationId, workspaceViewId: ctx.workspaceViewId,
    visibilityContext: ctx.visibilityContext, inputs: [{ workspaceRelativePath: file, snapshot: SNAPSHOT }], transform: ctx.transform,
  });
}

describe("incarnation-partitioned cache", () => {
  let tmp: string;
  let home: string;
  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g42-")));
    home = path.join(tmp, "home");
    const records = createIncarnationRecords({ root: home });
    await records.create(record(INC_A));
    await records.create(record(INC_B));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("stores an artifact under its incarnation directory and reads it back after a restart", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    expect(await createIncarnationCache({ root: home }).put(ctx, "outlines", env, { symbols: ["a"] })).toEqual({ status: "created" });
    const dir = path.join(home, "workspaces", WS, "incarnations", INC_A, "cache", "outlines");
    expect(fs.readdirSync(dir)).toEqual([`${env.artifactId}.json`]);
    const reopened = createIncarnationCache({ root: home });
    expect(await reopened.get(ctx, "outlines", env.artifactId)).toEqual({ status: "hit", envelope: env, payload: { symbols: ["a"] } });
  });

  it("does not let incarnation B read or share a directory with A, even for identical facts", async () => {
    const c = contexts();
    const ctxA = expected(c.docsView, c.docsContext, INC_A);
    const ctxB = expected(c.docsView, c.docsContext, INC_B);
    const envA = envelopeFor(ctxA);
    const cache = createIncarnationCache({ root: home });
    await cache.put(ctxA, "outlines", envA, { v: "a" });
    expect(await cache.get(ctxB, "outlines", envA.artifactId)).toEqual({ status: "miss", reason: "absent" });
    const envB = envelopeFor(ctxB);
    expect(envB.artifactId).not.toBe(envA.artifactId);
    await cache.put(ctxB, "outlines", envB, { v: "b" });
    expect(fs.existsSync(path.join(home, "workspaces", WS, "incarnations", INC_B, "cache", "outlines", `${envA.artifactId}.json`))).toBe(false);
    expect(await cache.get(ctxA, "outlines", envA.artifactId)).toMatchObject({ status: "hit", payload: { v: "a" } });
  });

  it("refuses an artifact copied into another incarnation's directory", async () => {
    const c = contexts();
    const ctxA = expected(c.docsView, c.docsContext, INC_A);
    const envA = envelopeFor(ctxA);
    // Plant A's artifact in B's partition, as a hostile or buggy copy would.
    await createRecordStore({ root: home }).write(
      `workspaces/${WS}/incarnations/${INC_B}/cache/outlines/${envA.artifactId}.json`,
      { envelope: envA, payload: { v: "a" } }, { expectedGeneration: 0 });
    const ctxB = expected(c.docsView, c.docsContext, INC_B);
    const got = await createIncarnationCache({ root: home }).get(ctxB, "outlines", envA.artifactId);
    expect(got.status).toBe("quarantined");
  });

  it("denies a docs-only view a source-wide artifact that already exists", async () => {
    const c = contexts();
    const srcCtx = expected(c.srcView, c.srcContext, INC_A);
    const docsCtx = expected(c.docsView, c.docsContext, INC_A);
    const srcEnv = envelopeFor(srcCtx, "src/secret.ts");
    const cache = createIncarnationCache({ root: home });
    await cache.put(srcCtx, "outlines", srcEnv, { facts: "source-wide" });
    const got = await cache.get(docsCtx, "outlines", srcEnv.artifactId);
    expect(got).toEqual({ status: "miss", reason: "view-mismatch" });
    expect(JSON.stringify(got)).not.toContain("source-wide");
  });

  it("refuses a put whose envelope does not match the expected context", async () => {
    const c = contexts();
    const docsCtx = expected(c.docsView, c.docsContext, INC_A);
    const srcEnv = envelopeFor(expected(c.srcView, c.srcContext, INC_A), "src/a.ts");
    const cache = createIncarnationCache({ root: home });
    expect(await cache.put(docsCtx, "outlines", srcEnv, {})).toEqual({ status: "refused", reason: "view-mismatch" });
    const otherInc = envelopeFor(expected(c.docsView, c.docsContext, INC_B));
    expect(await cache.put(docsCtx, "outlines", otherInc, {})).toEqual({ status: "refused", reason: "incarnation-mismatch" });
    expect(fs.existsSync(path.join(home, "workspaces", WS, "incarnations", INC_A, "cache"))).toBe(false);
  });

  it("refuses every access once the incarnation is replaced, and the successor starts empty", async () => {
    const c = contexts();
    const ctxA = expected(c.docsView, c.docsContext, INC_A);
    const envA = envelopeFor(ctxA);
    const cache = createIncarnationCache({ root: home });
    await cache.put(ctxA, "outlines", envA, { v: "old" });
    const INC_C = generateTypedId("incarnation");
    await createIncarnationRecords({ root: home }).replace(WS, INC_A, record(INC_C), "same-path replacement");
    expect(await cache.get(ctxA, "outlines", envA.artifactId)).toEqual({ status: "miss", reason: "incarnation-not-attachable" });
    expect(await cache.put(ctxA, "outlines", envelopeFor(ctxA, "docs/b.md"), {})).toEqual({ status: "refused", reason: "incarnation-not-attachable" });
    const ctxC = expected(c.docsView, c.docsContext, INC_C);
    expect(await cache.get(ctxC, "outlines", envA.artifactId)).toEqual({ status: "miss", reason: "absent" });
  });

  it("refuses a suspect, unknown or absent incarnation", async () => {
    const c = contexts();
    const records = createIncarnationRecords({ root: home });
    const INC_S = generateTypedId("incarnation");
    const INC_U = generateTypedId("incarnation");
    const INC_X = generateTypedId("incarnation");
    await records.create(record(INC_S, "suspect"));
    await records.create(record(INC_U, "unknown"));
    const cache = createIncarnationCache({ root: home });
    for (const inc of [INC_S, INC_U, INC_X]) {
      const ctx = expected(c.docsView, c.docsContext, inc);
      expect(await cache.put(ctx, "outlines", envelopeFor(ctx), {})).toEqual({ status: "refused", reason: "incarnation-not-attachable" });
    }
  });

  it("refuses all access while the incarnation record is quarantined", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const cache = createIncarnationCache({ root: home });
    await cache.put(ctx, "outlines", env, {});
    await createIncarnationRecords({ root: home }).quarantine(WS, INC_A, "test");
    expect(await cache.get(ctx, "outlines", env.artifactId)).toEqual({ status: "miss", reason: "incarnation-not-attachable" });
    expect(await cache.put(ctx, "outlines", envelopeFor(ctx, "docs/b.md"), {})).toEqual({ status: "refused", reason: "incarnation-not-attachable" });
  });

  it("creates a concurrent put of one artifact once and lands all distinct artifacts", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const results = await Promise.all(Array.from({ length: 8 }, () => createIncarnationCache({ root: home }).put(ctx, "maps", env, { n: 1 })));
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.status === "exists")).toHaveLength(7);
    const envs = Array.from({ length: 6 }, (_, i) => envelopeFor(ctx, `docs/f${String(i)}.md`));
    const landed = await Promise.all(envs.map((e) => createIncarnationCache({ root: home }).put(ctx, "maps", e, { id: e.artifactId })));
    expect(landed.every((r) => r.status === "created")).toBe(true);
    const cache = createIncarnationCache({ root: home });
    for (const e of envs) expect(await cache.get(ctx, "maps", e.artifactId)).toMatchObject({ status: "hit", payload: { id: e.artifactId } });
  });

  it("keeps the first artifact on a repeated put", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const cache = createIncarnationCache({ root: home });
    await cache.put(ctx, "documents", env, { v: 1 });
    expect(await cache.put(ctx, "documents", env, { v: 2 })).toEqual({ status: "exists" });
    expect(await cache.get(ctx, "documents", env.artifactId)).toMatchObject({ payload: { v: 1 } });
  });

  it("fails closed on a quarantined artifact instead of reporting absent or recreating it", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const cache = createIncarnationCache({ root: home });
    await cache.put(ctx, "outlines", env, { v: 1 });
    const rel = `workspaces/${WS}/incarnations/${INC_A}/cache/outlines/${env.artifactId}.json`;
    await createRecordStore({ root: home }).quarantine(rel, "test");
    expect(await cache.get(ctx, "outlines", env.artifactId)).toMatchObject({ status: "quarantined" });
    await expect(cache.put(ctx, "outlines", env, { v: 2 })).rejects.toThrow(/quarantined/);
    expect(fs.existsSync(path.join(home, rel))).toBe(false);
  });

  it("quarantines and reports an invalid existing record on a put conflict instead of returning exists", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const rel = `workspaces/${WS}/incarnations/${INC_A}/cache/outlines/${env.artifactId}.json`;
    const store = createRecordStore({ root: home });
    await store.write(rel, { envelope: env, payload: {}, extra: true }, { expectedGeneration: 0 });
    const cache = createIncarnationCache({ root: home });
    await expect(cache.put(ctx, "outlines", env, { v: 1 })).rejects.toThrow(/quarantined/);
    expect(fs.existsSync(path.join(home, rel))).toBe(false);
    expect(await store.findQuarantine(rel)).toBeDefined();
  });

  it("refuses an artifact whose quarantine sibling exists even when the original file reappears", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const cache = createIncarnationCache({ root: home });
    await cache.put(ctx, "outlines", env, { v: 1 });
    const rel = `workspaces/${WS}/incarnations/${INC_A}/cache/outlines/${env.artifactId}.json`;
    const saved = fs.readFileSync(path.join(home, rel));
    await createRecordStore({ root: home }).quarantine(rel, "test");
    fs.writeFileSync(path.join(home, rel), saved, { mode: 0o600 });
    expect(await cache.get(ctx, "outlines", env.artifactId)).toMatchObject({ status: "quarantined" });
    await expect(cache.put(ctx, "outlines", env, { v: 2 })).rejects.toThrow(/quarantined/);
  });

  it("quarantines tampered records: unknown fields, a foreign file name, a mutated envelope", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const other = envelopeFor(ctx, "docs/other.md");
    const store = createRecordStore({ root: home });
    const dir = `workspaces/${WS}/incarnations/${INC_A}/cache/outlines`;
    const cache = createIncarnationCache({ root: home });
    await store.write(`${dir}/${env.artifactId}.json`, { envelope: env, payload: {}, extra: true }, { expectedGeneration: 0 });
    expect((await cache.get(ctx, "outlines", env.artifactId)).status).toBe("quarantined");
    await store.write(`${dir}/${other.artifactId}.json`, { envelope: env, payload: {} }, { expectedGeneration: 0 });
    expect((await cache.get(ctx, "outlines", other.artifactId)).status).toBe("quarantined");
    const third = envelopeFor(ctx, "docs/third.md");
    const mutated = { ...third, workspaceId: 7 };
    await store.write(`${dir}/${third.artifactId}.json`, { envelope: mutated, payload: {} }, { expectedGeneration: 0 });
    expect((await cache.get(ctx, "outlines", third.artifactId)).status).toBe("quarantined");
  });

  it("rejects an unknown kind and a malformed artifact id before touching storage", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const env = envelopeFor(ctx);
    const cache = createIncarnationCache({ root: home });
    await expect(cache.get(ctx, "../outlines" as never, env.artifactId)).rejects.toThrow(RangeError);
    await expect(cache.put(ctx, "raw" as never, env, {})).rejects.toThrow(RangeError);
    await expect(cache.get(ctx, "outlines", "../../metadata")).rejects.toThrow(RangeError);
    await expect(cache.get({ ...ctx, incarnationId: "../x" }, "outlines", env.artifactId)).rejects.toThrow();
  });

  it("rejects a payload that is not JSON-serializable data", async () => {
    const c = contexts();
    const ctx = expected(c.docsView, c.docsContext, INC_A);
    const cache = createIncarnationCache({ root: home });
    await expect(cache.put(ctx, "outlines", envelopeFor(ctx), { f: () => 1 } as never)).rejects.toThrow(RangeError);
  });
});
