import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, type VisibilityContext } from "../../../src/daemon/workspace-views.js";
import { deriveTypedId } from "../../../src/identity/id-codec.js";
import {
  buildArtifactEnvelope,
  checkArtifactAttach,
  parseArtifactEnvelope,
  type ArtifactEnvelope,
  type ArtifactSnapshot,
} from "../../../src/cache/artifact-envelope.js";

const WS = "ws_4ryqae2e6yt3ihteu43qq35fzu";
const INC_A = deriveTypedId("incarnation", ["test", "a"]);
const INC_B = deriveTypedId("incarnation", ["test", "b"]);
const TRANSFORM = { name: "tree-sitter-outline", version: "1.2.3" };

function snapshot(overrides: Partial<ArtifactSnapshot> = {}): ArtifactSnapshot {
  return { fileIdentity: "dev1:ino9", size: 1234, mtimeNs: "1700000000123456789", sha256: null, stability: "stable", ...overrides };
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
  return { views, docsView, srcView, docsContext: open(docsView), srcContext: open(srcView), open };
}

function build(viewId: string, context: VisibilityContext, incarnationId = INC_A, path = "docs/a.md"): ArtifactEnvelope {
  return buildArtifactEnvelope({
    workspaceId: WS, incarnationId, workspaceViewId: viewId, visibilityContext: context,
    inputs: [{ workspaceRelativePath: path, snapshot: snapshot() }], transform: TRANSFORM,
  });
}

function expectedFor(viewId: string, context: VisibilityContext, incarnationId = INC_A) {
  return { workspaceId: WS, incarnationId, workspaceViewId: viewId, visibilityContext: context, transform: TRANSFORM };
}

describe("artifact envelope shape", () => {
  it("carries every field the slice 0 contract requires and round-trips through JSON", () => {
    const c = contexts();
    const env = build(c.docsView, c.docsContext);
    const contract = JSON.parse(fs.readFileSync("schemas/graft-workspace-store-slice0.contract.json", "utf8")) as {
      persistedObjects: { kind: string; requiredFields: string[] }[];
    };
    const required = contract.persistedObjects.find((r) => r.kind === "artifact-envelope")?.requiredFields ?? [];
    expect(required.length).toBeGreaterThan(0);
    for (const field of required) expect(Object.keys(env)).toContain(field);
    expect(env.incarnationId).toBe(INC_A);
    expect(env.policyDigest).toBe(c.docsContext.policyDigest);
    const parsed = parseArtifactEnvelope(JSON.parse(JSON.stringify(env)));
    expect(parsed).toEqual({ ok: true, envelope: env });
  });

  it("stores digests only, never the grant ID or credential material", () => {
    const c = contexts();
    const text = JSON.stringify(build(c.docsView, c.docsContext));
    expect(text).not.toContain(c.docsContext.grantId);
  });

  it("refuses an unstable snapshot at build and parse", () => {
    const c = contexts();
    expect(() => buildArtifactEnvelope({
      workspaceId: WS, incarnationId: INC_A, workspaceViewId: c.docsView, visibilityContext: c.docsContext,
      inputs: [{ workspaceRelativePath: "docs/a.md", snapshot: snapshot({ stability: "unstable" as "stable" }) }], transform: TRANSFORM,
    })).toThrow(RangeError);
    const raw = JSON.parse(JSON.stringify(build(c.docsView, c.docsContext)));
    raw.inputs[0].snapshot.stability = "unstable";
    expect(parseArtifactEnvelope(raw)).toMatchObject({ ok: false });
  });

  it("rejects unknown fields at every level", () => {
    const c = contexts();
    const base = JSON.parse(JSON.stringify(build(c.docsView, c.docsContext)));
    const top = { ...base, extra: 1 };
    const input = structuredClone(base); input.inputs[0].extra = 1;
    const snap = structuredClone(base); snap.inputs[0].snapshot.extra = 1;
    const tr = structuredClone(base); tr.transform.extra = 1;
    for (const bad of [top, input, snap, tr]) expect(parseArtifactEnvelope(bad)).toMatchObject({ ok: false });
  });

  it("rejects malformed IDs, tampered artifact IDs, bad paths and unordered or duplicate inputs", () => {
    const c = contexts();
    const base: unknown = JSON.parse(JSON.stringify(buildArtifactEnvelope({
      workspaceId: WS, incarnationId: INC_A, workspaceViewId: c.docsView, visibilityContext: c.docsContext,
      inputs: [
        { workspaceRelativePath: "docs/a.md", snapshot: snapshot() },
        { workspaceRelativePath: "docs/b.md", snapshot: snapshot() },
      ], transform: TRANSFORM,
    })));
    expect(parseArtifactEnvelope(base)).toMatchObject({ ok: true });
    interface RawInput { workspaceRelativePath: string; snapshot: { size: number; mtimeNs: string } }
    interface Raw { schemaVersion: number; artifactId: string; incarnationId: string; workspaceViewId: string; visibilityContextDigest: string; inputs: [RawInput, RawInput] }
    const mutations: ((e: Raw) => void)[] = [
      (e) => { e.incarnationId = "wi_nope"; },
      (e) => { e.workspaceViewId = INC_A; },
      (e) => { e.artifactId = e.artifactId.replace(/.$/, e.artifactId.endsWith("a") ? "b" : "a"); },
      (e) => { e.inputs[0].workspaceRelativePath = "../escape"; },
      (e) => { e.inputs[0].workspaceRelativePath = "/abs"; },
      (e) => { e.inputs.reverse(); },
      (e) => { e.inputs[1] = structuredClone(e.inputs[0]); },
      (e) => { e.schemaVersion = 2; },
      (e) => { e.inputs[0].snapshot.size = -1; },
      (e) => { e.inputs[0].snapshot.mtimeNs = "12.5"; },
      (e) => { e.visibilityContextDigest = "nothex"; },
    ];
    for (const m of mutations) {
      const copy = structuredClone(base) as Raw;
      m(copy);
      expect(parseArtifactEnvelope(copy)).toMatchObject({ ok: false });
    }
  });

  it("builder refuses empty input lists, duplicate paths and bad paths", () => {
    const c = contexts();
    const mk = (inputs: { workspaceRelativePath: string; snapshot: ArtifactSnapshot }[]) => () => buildArtifactEnvelope({
      workspaceId: WS, incarnationId: INC_A, workspaceViewId: c.docsView, visibilityContext: c.docsContext, inputs, transform: TRANSFORM,
    });
    expect(mk([])).toThrow(RangeError);
    expect(mk([{ workspaceRelativePath: "a", snapshot: snapshot() }, { workspaceRelativePath: "a", snapshot: snapshot() }])).toThrow(RangeError);
    expect(mk([{ workspaceRelativePath: "a/../b", snapshot: snapshot() }])).toThrow(RangeError);
  });

  it("orders inputs canonically so input order never changes the artifact ID", () => {
    const c = contexts();
    const mk = (paths: string[]) => buildArtifactEnvelope({
      workspaceId: WS, incarnationId: INC_A, workspaceViewId: c.docsView, visibilityContext: c.docsContext,
      inputs: paths.map((p) => ({ workspaceRelativePath: p, snapshot: snapshot() })), transform: TRANSFORM,
    });
    expect(mk(["docs/b.md", "docs/a.md"])).toEqual(mk(["docs/a.md", "docs/b.md"]));
  });
});

describe("artifact attach", () => {
  it("attaches under the exact producing view, incarnation, context and transform", () => {
    const c = contexts();
    expect(checkArtifactAttach(build(c.docsView, c.docsContext), expectedFor(c.docsView, c.docsContext))).toEqual({ ok: true });
  });

  it("a docs-only view cannot receive a source-wide artifact that exists", () => {
    const c = contexts();
    const srcWide = build(c.srcView, c.srcContext, INC_A, "src/x.ts");
    expect(checkArtifactAttach(srcWide, expectedFor(c.docsView, c.docsContext))).toEqual({ ok: false, reason: "view-mismatch" });
  });

  it("a same-path replacement incarnation cannot reuse the old artifact", () => {
    const c = contexts();
    const old = build(c.docsView, c.docsContext, INC_A);
    expect(checkArtifactAttach(old, expectedFor(c.docsView, c.docsContext, INC_B))).toEqual({ ok: false, reason: "incarnation-mismatch" });
    expect(build(c.docsView, c.docsContext, INC_B).artifactId).not.toBe(old.artifactId);
  });

  it("another workspace, a narrowed context, a policy change and a transform change are misses", () => {
    const c = contexts();
    const env = build(c.docsView, c.docsContext);
    const other = deriveTypedId("workspace", ["other"]);
    expect(checkArtifactAttach(env, { ...expectedFor(c.docsView, c.docsContext), workspaceId: other })).toEqual({ ok: false, reason: "workspace-mismatch" });
    // A new grant over the same view and policy still attaches: the cache outlives a session.
    expect(checkArtifactAttach(env, expectedFor(c.docsView, c.open(c.docsView)))).toEqual({ ok: true });
    expect(checkArtifactAttach(env, expectedFor(c.docsView, { ...c.docsContext, scopeDigest: "sha256:narrower" })))
      .toEqual({ ok: false, reason: "visibility-mismatch" });
    c.views.setPolicy({ tightened: true });
    expect(checkArtifactAttach(env, expectedFor(c.docsView, c.open(c.docsView)))).toEqual({ ok: false, reason: "policy-mismatch" });
    expect(checkArtifactAttach(env, { ...expectedFor(c.docsView, c.docsContext), transform: { name: TRANSFORM.name, version: "2.0.0" } }))
      .toEqual({ ok: false, reason: "transform-mismatch" });
  });

  it("refuses a tampered envelope presented as a parsed value", () => {
    const c = contexts();
    const raw = JSON.parse(JSON.stringify(build(c.srcView, c.srcContext)));
    raw.workspaceViewId = c.docsView; // forge the view; artifactId no longer matches
    expect(parseArtifactEnvelope(raw)).toMatchObject({ ok: false });
  });
});

describe("restart and concurrency", () => {
  it("a fresh process-equivalent build reproduces the same artifact ID", () => {
    const a = contexts();
    const b = contexts();
    expect(build(a.docsView, a.docsContext).artifactId).toBe(build(b.docsView, b.docsContext).artifactId);
  });

  it("concurrent builds and parses agree and never cross-contaminate views", async () => {
    const c = contexts();
    const results = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
      await Promise.resolve();
      const docs = i % 2 === 0;
      const env = docs ? build(c.docsView, c.docsContext) : build(c.srcView, c.srcContext, INC_A, "src/x.ts");
      const parsed = parseArtifactEnvelope(JSON.parse(JSON.stringify(env)));
      const attach = checkArtifactAttach(env, expectedFor(c.docsView, c.docsContext));
      return { docs, id: env.artifactId, parsed, attach };
    }));
    expect(new Set(results.filter((r) => r.docs).map((r) => r.id)).size).toBe(1);
    expect(new Set(results.filter((r) => !r.docs).map((r) => r.id)).size).toBe(1);
    for (const r of results) {
      expect(r.parsed).toMatchObject({ ok: true });
      expect(r.attach).toEqual(r.docs ? { ok: true } : { ok: false, reason: "view-mismatch" });
    }
  });
});
