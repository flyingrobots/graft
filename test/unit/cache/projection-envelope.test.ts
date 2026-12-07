import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { WorkspaceViewRegistry, type VisibilityContext } from "../../../src/daemon/workspace-views.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createIncarnationCache } from "../../../src/cache/incarnation-cache.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import {
  buildProjectionEnvelope,
  checkProjectionAttach,
  parseProjectionEnvelope,
  parseStoredProjection,
  projectionCacheContext,
  toStoredProjection,
  type ProjectionEnvelope,
  type ProjectionExpectation,
} from "../../../src/cache/projection-envelope.js";
import { projectPageProvenance } from "../../../src/adapters/pdf-page-provenance.js";
import type { PdfTextResult } from "../../../src/adapters/pdf-text-converter.js";

const WS = generateTypedId("workspace");
const INC_A = generateTypedId("incarnation");
const INC_B = generateTypedId("incarnation");
const NOW = "2026-12-06T00:00:00.000Z";
const SNAPSHOT = { fileIdentity: "dev1:ino9", size: 1234, mtimeNs: "1700000000123456789", sha256: null, stability: "stable" } as const;
const CONVERTER = { name: "pdftotext", version: "26.12.0", sha256: "ab".repeat(32) } as const;
const OPTIONS = {
  projection: "page-provenance",
  convertedFormat: "text",
  limits: { timeoutMs: 10_000, maxOutputBytes: 1_000_000, maxMemoryBytes: 256_000_000 },
} as const;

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

function expectation(viewId: string, visibilityContext: VisibilityContext, over: Partial<ProjectionExpectation> = {}): ProjectionExpectation {
  return {
    workspaceId: WS, incarnationId: INC_A, workspaceViewId: viewId, visibilityContext,
    input: { workspaceRelativePath: "docs/a.pdf", snapshot: { ...SNAPSHOT } },
    converter: { ...CONVERTER }, options: structuredClone(OPTIONS) as ProjectionExpectation["options"],
    ...over,
  };
}

function build(e: ProjectionExpectation): ProjectionEnvelope {
  return buildProjectionEnvelope(e);
}

// Tests mutate loosely typed JSON copies to forge stored records.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
const PROSE = "The quick brown fox jumps over the lazy dog near the river bank.";
function provenance(version: string = CONVERTER.version) {
  const text = `${PROSE}\n\f`;
  const result = {
    outcome: "converted", convertedFormat: "text", text, pages: 1, textCoverage: "full", warnings: [],
    artifactSha256: crypto.createHash("sha256").update(text, "utf-8").digest("hex"),
    converter: { ...CONVERTER, version }, guarantees: {},
  } as unknown as PdfTextResult;
  const out = projectPageProvenance(result);
  if (out.outcome !== "projected") throw new Error("not projected");
  return out;
}

describe("projection envelope shape", () => {
  it("records source snapshot, converter identity, options and policy context", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    expect(env.kind).toBe("document-projection-envelope");
    expect(env.sourceFormat).toBe("pdf");
    expect(env.converter).toEqual(CONVERTER);
    expect(env.options).toEqual(OPTIONS);
    expect(env.artifact.inputs).toEqual([{ workspaceRelativePath: "docs/a.pdf", snapshot: SNAPSHOT }]);
    expect(env.artifact.policyDigest).toBe(c.docsContext.policyDigest);
    expect(env.artifact.workspaceViewId).toBe(c.docsView);
    expect(env.artifact.incarnationId).toBe(INC_A);
    expect(JSON.stringify(env)).not.toContain(c.docsContext.grantId);
    expect(parseProjectionEnvelope(JSON.parse(JSON.stringify(env)))).toEqual(env);
  });

  it("gives a different artifact id for every input that can change the projection", () => {
    const c = contexts();
    const base = build(expectation(c.docsView, c.docsContext)).artifact.artifactId;
    const variants: Partial<ProjectionExpectation>[] = [
      { workspaceViewId: c.srcView, visibilityContext: c.srcContext },
      { incarnationId: INC_B },
      { input: { workspaceRelativePath: "docs/a.pdf", snapshot: { ...SNAPSHOT, size: 1235 } } },
      { converter: { ...CONVERTER, version: "26.12.1" } },
      { converter: { ...CONVERTER, sha256: "cd".repeat(32) } },
      { converter: { ...CONVERTER, sha256: null } },
      { options: { ...OPTIONS, limits: { ...OPTIONS.limits, maxOutputBytes: 999 } } },
    ];
    const ids = variants.map((v) => build(expectation(c.docsView, c.docsContext, v)).artifact.artifactId);
    expect(new Set([base, ...ids]).size).toBe(variants.length + 1);
  });

  it("refuses invalid builds", () => {
    const c = contexts();
    const e = expectation(c.docsView, c.docsContext);
    expect(() => build({ ...e, converter: { ...CONVERTER, name: "other" } as never })).toThrow(RangeError);
    expect(() => build({ ...e, options: { ...OPTIONS, limits: { ...OPTIONS.limits, timeoutMs: 0 } } })).toThrow(RangeError);
    expect(() => build({ ...e, options: { ...OPTIONS, projection: "outline" } as never })).toThrow(RangeError);
    expect(() => build({ ...e, workspaceViewId: "view_nope" })).toThrow(RangeError);
    expect(() => build({ ...e, input: { workspaceRelativePath: "../x.pdf", snapshot: SNAPSHOT } })).toThrow(RangeError);
    expect(() => build({ ...e, extra: 1 } as never)).toThrow(RangeError);
  });
});

describe("projection envelope parsing", () => {
  function forged(mutate: (copy: Loose) => void): unknown {
    const c = contexts();
    const copy = JSON.parse(JSON.stringify(build(expectation(c.docsView, c.docsContext)))) as Loose;
    mutate(copy);
    return copy;
  }

  it.each<[string, (copy: Loose) => void]>([
    ["unknown top-level field", (x) => { x.extra = 1; }],
    ["unknown nested converter field", (x) => { x.converter.extra = 1; }],
    ["unknown options field", (x) => { x.options.extra = 1; }],
    ["unknown limits field", (x) => { x.options.limits.extra = 1; }],
    ["unknown artifact field", (x) => { x.artifact.extra = 1; }],
    ["numeric workspace id", (x) => { x.artifact.workspaceId = 7; }],
    ["wrong kind", (x) => { x.kind = "page-provenance"; }],
    ["converter version changed without options digest", (x) => { x.converter.version = "9"; }],
    ["options changed without digest", (x) => { x.options.limits.timeoutMs = 1; }],
    ["options digest forged", (x) => { x.optionsDigest = `sha256:${"0".repeat(64)}`; }],
    ["transform name changed", (x) => { x.artifact.transform.name = "tree-sitter-outline"; }],
    ["two inputs", (x) => { x.artifact.inputs.push({ ...x.artifact.inputs[0], workspaceRelativePath: "docs/b.pdf" }); }],
    ["artifact id forged", (x) => { x.artifact.artifactId = `art_${"0".repeat(32)}`; }],
  ])("rejects %s", (_name, mutate) => {
    expect(parseProjectionEnvelope(forged(mutate))).toBeNull();
  });

  it("rejects inherited, accessor and non-plain values", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    const json = JSON.parse(JSON.stringify(env)) as Record<string, unknown>;
    const inheritedKind = Object.create({ kind: env.kind }) as Record<string, unknown>;
    for (const [k, v] of Object.entries(json)) if (k !== "kind") inheritedKind[k] = v;
    expect(parseProjectionEnvelope(inheritedKind)).toBeNull();
    const accessor = { ...json };
    Object.defineProperty(accessor, "sourceFormat", { get: () => "pdf", enumerable: true });
    expect(parseProjectionEnvelope(accessor)).toBeNull();
    expect(parseProjectionEnvelope(null)).toBeNull();
    expect(parseProjectionEnvelope([])).toBeNull();
    expect(parseProjectionEnvelope(Object.create(null) as unknown)).toBeNull();
  });

  it("returns a fresh copy that shares nothing with the input", () => {
    const c = contexts();
    const json = JSON.parse(JSON.stringify(build(expectation(c.docsView, c.docsContext)))) as ProjectionEnvelope;
    const parsed = parseProjectionEnvelope(json);
    expect(parsed).toEqual(json);
    expect(parsed).not.toBe(json);
    expect(parsed?.artifact).not.toBe(json.artifact);
    expect(parsed?.artifact.inputs[0]).not.toBe(json.artifact.inputs[0]);
    expect(parsed?.artifact.inputs[0]?.snapshot).not.toBe(json.artifact.inputs[0]?.snapshot);
    expect(parsed?.converter).not.toBe(json.converter);
    expect(parsed?.options.limits).not.toBe(json.options.limits);
    (json.options.limits as { timeoutMs: number }).timeoutMs = 1;
    expect(parsed?.options.limits.timeoutMs).toBe(OPTIONS.limits.timeoutMs);
  });

  it("reads each caller field at most once when building", () => {
    const c = contexts();
    let reads = 0;
    const e = expectation(c.docsView, c.docsContext);
    const params = { ...e, converter: { ...CONVERTER } };
    Object.defineProperty(params, "converter", {
      enumerable: true,
      get: () => { reads += 1; return { ...CONVERTER, version: reads === 1 ? "26.12.0" : "evil" }; },
    });
    // Accessors on caller objects are refused outright, so nothing is ever read twice.
    expect(() => build(params)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it("does not echo the caller's object", () => {
    const c = contexts();
    const e = expectation(c.docsView, c.docsContext);
    const env = build(e);
    (e.input.snapshot as { size: number }).size = 1;
    (e.options.limits as { timeoutMs: number }).timeoutMs = 1;
    (e.converter as { version: string }).version = "x";
    expect(env.artifact.inputs[0]?.snapshot.size).toBe(SNAPSHOT.size);
    expect(env.options.limits.timeoutMs).toBe(OPTIONS.limits.timeoutMs);
    expect(env.converter.version).toBe(CONVERTER.version);
  });
});

describe("projection attach", () => {
  const cases: [string, (c: ReturnType<typeof contexts>) => Partial<ProjectionExpectation>, string][] = [
    ["workspace", () => ({ workspaceId: generateTypedId("workspace") }), "workspace-mismatch"],
    ["incarnation", () => ({ incarnationId: INC_B }), "incarnation-mismatch"],
    ["view", (c) => ({ workspaceViewId: c.srcView }), "view-mismatch"],
    ["source", () => ({ input: { workspaceRelativePath: "docs/a.pdf", snapshot: { ...SNAPSHOT, mtimeNs: "1" } } }), "source-mismatch"],
    ["source path", () => ({ input: { workspaceRelativePath: "docs/b.pdf", snapshot: { ...SNAPSHOT } } }), "source-mismatch"],
    ["converter version", () => ({ converter: { ...CONVERTER, version: "27" } }), "converter-mismatch"],
    ["converter hash", () => ({ converter: { ...CONVERTER, sha256: null } }), "converter-mismatch"],
    ["options", () => ({ options: { ...OPTIONS, limits: { ...OPTIONS.limits, timeoutMs: 1 } } }), "options-mismatch"],
  ];

  it("attaches to the exact context", () => {
    const c = contexts();
    const e = expectation(c.docsView, c.docsContext);
    expect(checkProjectionAttach(build(e), e)).toEqual({ ok: true });
  });

  it.each(cases)("misses with a named reason when the %s differs", (_n, over, reason) => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    expect(checkProjectionAttach(env, expectation(c.docsView, c.docsContext, over(c)))).toEqual({ ok: false, reason });
  });

  it("does not let a docs-only view attach a projection recorded under a broader view", () => {
    const c = contexts();
    const broad = build(expectation(c.srcView, c.srcContext));
    expect(checkProjectionAttach(broad, expectation(c.docsView, c.docsContext))).toEqual({ ok: false, reason: "view-mismatch" });
  });

  it("misses on a policy or visibility change under the same view", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    const policy = expectation(c.docsView, { ...c.docsContext, policyDigest: `sha256:${"1".repeat(64)}` });
    expect(checkProjectionAttach(env, policy)).toEqual({ ok: false, reason: "policy-mismatch" });
    const scope = expectation(c.docsView, { ...c.docsContext, scopeDigest: `sha256:${"2".repeat(64)}` });
    expect(checkProjectionAttach(env, scope)).toEqual({ ok: false, reason: "visibility-mismatch" });
  });

  it("ignores the session grant, which does not outlive a session", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    const other = expectation(c.docsView, { ...c.docsContext, grantId: "grant_other", grantEpoch: 99 });
    expect(checkProjectionAttach(env, other)).toEqual({ ok: true });
  });
});

describe("stored projection record", () => {
  it("round-trips and matches its key", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    const stored = toStoredProjection(env, provenance());
    const parsed = parseStoredProjection(JSON.parse(JSON.stringify(stored)), env.artifact.artifactId);
    expect(parsed?.envelope).toEqual(env);
    expect(parsed?.provenance).toEqual(provenance());
  });

  it("refuses a record read under another key", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    const other = build(expectation(c.srcView, c.srcContext));
    const stored = JSON.parse(JSON.stringify(toStoredProjection(env, provenance()))) as unknown;
    expect(parseStoredProjection(stored, other.artifact.artifactId)).toBeNull();
    expect(parseStoredProjection(stored, "not-an-id")).toBeNull();
  });

  it("refuses provenance from another converter, unknown fields and non-projected outcomes", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    const id = env.artifact.artifactId;
    expect(() => toStoredProjection(env, provenance("1.0.0"))).toThrow(RangeError);
    expect(() => toStoredProjection(env, { kind: "page-provenance", schemaVersion: 1, outcome: "not_converted", conversion: "failed" })).toThrow(RangeError);
    const good = JSON.parse(JSON.stringify(toStoredProjection(env, provenance()))) as Loose;
    expect(parseStoredProjection({ ...good, extra: 1 }, id)).toBeNull();
    expect(parseStoredProjection({ ...good, payload: { ...good.payload, extra: 1 } }, id)).toBeNull();
    const swapped = structuredClone(good);
    swapped.payload.provenance.converter.version = "2.0.0";
    expect(parseStoredProjection(swapped, id)).toBeNull();
    const mismatchedEnvelope = structuredClone(good);
    mismatchedEnvelope.envelope.transform.version = "x";
    expect(parseStoredProjection(mismatchedEnvelope, id)).toBeNull();
    const sha = structuredClone(good);
    sha["payload"]["provenance"]["converter"]["sha256"] = "cd".repeat(32);
    expect(parseStoredProjection(sha, id)).toBeNull();
    const nested = structuredClone(good);
    nested.payload.projection.converter.version = "9";
    expect(parseStoredProjection(nested, id)).toBeNull();
  });

  it("only stores a payload that carries its own projection envelope", () => {
    const c = contexts();
    const env = build(expectation(c.docsView, c.docsContext));
    const other = build(expectation(c.srcView, c.srcContext));
    const good = JSON.parse(JSON.stringify(toStoredProjection(env, provenance()))) as Loose;
    good.payload.projection = JSON.parse(JSON.stringify(other));
    expect(parseStoredProjection(good, env.artifact.artifactId)).toBeNull();
  });
});

describe("incarnation cache round trip", () => {
  let tmp: string;
  let home: string;
  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g114-")));
    home = path.join(tmp, "home");
    const records = createIncarnationRecords({ root: home });
    for (const incarnationId of [INC_A, INC_B]) {
      await records.create({
        schemaVersion: 1, workspaceId: WS, incarnationId, incarnationStatus: "confirmed",
        evidence: { canonicalRoot: "/work/graft" }, createdAt: NOW, updatedAt: NOW,
      });
    }
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("partitions by incarnation and view and survives a restart", async () => {
    const c = contexts();
    const e = expectation(c.docsView, c.docsContext);
    const env = build(e);
    const ctx = projectionCacheContext(e);
    const put = await createIncarnationCache({ root: home }).put(ctx, "documents", env.artifact, toStoredProjection(env, provenance()).payload);
    expect(put).toEqual({ status: "created" });
    const dir = path.join(home, "workspaces", WS, "incarnations", INC_A, "cache", "documents");
    expect(fs.readdirSync(dir)).toEqual([`${env.artifact.artifactId}.json`]);

    const hit = await createIncarnationCache({ root: home }).get(ctx, "documents", env.artifact.artifactId);
    if (hit.status !== "hit") throw new Error(`expected hit, got ${hit.status}`);
    expect(parseStoredProjection({ envelope: hit.envelope, payload: hit.payload }, env.artifact.artifactId)?.envelope).toEqual(env);

    const cache = createIncarnationCache({ root: home });
    const otherView = projectionCacheContext(expectation(c.srcView, c.srcContext));
    expect((await cache.get(otherView, "documents", env.artifact.artifactId)).status).toBe("miss");
    const otherInc = projectionCacheContext({ ...e, incarnationId: INC_B });
    expect(await cache.get(otherInc, "documents", env.artifact.artifactId)).toEqual({ status: "miss", reason: "absent" });
  });
});
