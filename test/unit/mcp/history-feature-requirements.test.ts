import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput, type HistoryCoverage } from "../../../src/mcp/history-binding.js";
import { createBindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { assessFeature, requirementFor } from "../../../src/mcp/history-feature-requirements.js";
import { createSelectionAssessor } from "../../../src/mcp/history-scope-completeness.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

const T = (day: number) => `2026-06-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const cov = (over: Partial<HistoryCoverage> = {}): HistoryCoverage => ({
  basis: "git-history", through: { observedAt: T(20) }, continuity: "continuous", ...over,
});

describe("requirementFor", () => {
  it("classifies repository-wide features as whole-workspace and full-history", () => {
    for (const f of ["dead-symbol", "never-referenced"]) {
      expect(requirementFor(f)).toMatchObject({ spatialClaim: "whole-workspace", temporalClaim: "full-history", minSpatial: "complete", minTemporal: "complete" });
    }
  });
  it("classifies windowed features as tolerating partial coverage", () => {
    expect(requirementFor("symbol-history")).toMatchObject({ temporalClaim: "windowed", minSpatial: "partial", minTemporal: "partial" });
  });
  it("refuses unknown and inherited feature names", () => {
    expect(() => requirementFor("bogus")).toThrow(/feature/);
    expect(() => requirementFor("toString")).toThrow(/feature/);
    expect(() => requirementFor("__proto__")).toThrow(/feature/);
    expect(() => requirementFor(7 as never)).toThrow(/feature/);
  });
});

describe("assessFeature", () => {
  let root: string;
  let storeRoot: string;
  const ws = generateTypedId("workspace");
  const nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  const tree = (r: string, ...include: string[]) => ({ root: r, include: include.length > 0 ? include : ["**/*"], exclude: [] as string[] });
  const DOCS = tree("docs/");
  const ALL = tree("");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-hfr-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const open = (canSee?: () => boolean) => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    const selector = canSee === undefined ? createBindingSelector(repos, bindings) : createBindingSelector(repos, bindings, { canSee });
    return { bindings, assessor: createSelectionAssessor(selector) };
  };
  const make = async (scope: HistoryBindingInput["scope"], coverage: HistoryCoverage = cov()) => {
    const input: HistoryBindingInput = {
      historyBindingId: generateTypedId("historyBinding"), historyStoreId: generateTypedId("historyStore"),
      workspaceId: ws, incarnationId: generateTypedId("incarnation"), trackingScopeId: generateTypedId("trackingScope"),
      scope, storage: "graft-managed", provider: { kind: "echo-native", adapter: "echo" },
      watermark: { observedAt: new Date(nowMs).toISOString(), commit: "abc123" }, coverage,
      trackingAuthorizationRef: "ta_456", consentAuthorityRecordId: generateTypedId("consentAuthority"),
    };
    await open().bindings.activate(input);
    return { key: { workspaceId: ws, historyBindingId: input.historyBindingId } };
  };
  const run = (feature: string, scope: unknown, extra: Record<string, unknown> = {}) =>
    assessFeature(open().assessor, { feature, workspaceId: ws, scope, ...extra } as never);

  it("refuses a repository-wide dead-symbol claim from a docs-only binding", async () => {
    await make(DOCS);
    for (const feature of ["dead-symbol", "never-referenced"]) {
      const r = await run(feature, DOCS);
      expect(r).toMatchObject({ status: "assessed", satisfied: false, shortfalls: ["spatial"], scopeCompleteness: "insufficient" });
    }
    // A request for the whole workspace selects no docs-only binding at all.
    expect(await run("dead-symbol", ALL)).toEqual({ status: "none" });
  });

  it("satisfies dead-symbol with whole-workspace continuous coverage", async () => {
    await make(ALL);
    expect(await run("dead-symbol", ALL)).toMatchObject({ satisfied: true, shortfalls: [], scopeCompleteness: "complete", temporalCompleteness: "complete" });
  });

  it("does not satisfy a complete need with gapped, unknown or late-starting coverage", async () => {
    await make(ALL, cov({ continuity: "gapped" }));
    expect(await run("dead-symbol", ALL)).toMatchObject({ satisfied: false, shortfalls: ["temporal"] });
    await fs.promises.rm(storeRoot, { recursive: true, force: true });
    await make(ALL, cov({ continuity: "unknown" }));
    expect(await run("structural-churn", ALL)).toMatchObject({ satisfied: false, shortfalls: ["temporal"], temporalCompleteness: "unknown" });
    await fs.promises.rm(storeRoot, { recursive: true, force: true });
    await make(ALL, cov({ from: { commit: "base123" } }));
    expect(await run("dead-symbol", ALL)).toMatchObject({ satisfied: false, shortfalls: ["temporal"] });
  });

  it("reports both shortfalls when both dimensions fall short", async () => {
    await make(DOCS, cov({ continuity: "gapped" }));
    expect(await run("dead-symbol", DOCS)).toMatchObject({ satisfied: false, shortfalls: ["spatial", "temporal"] });
  });

  it("lets windowed features accept partial coverage but not insufficient", async () => {
    await make(DOCS, cov({ from: { observedAt: T(5) } }));
    const partial = await run("symbol-history", DOCS, { window: { from: { observedAt: T(1) }, through: { observedAt: T(10) } } });
    expect(partial).toMatchObject({ satisfied: true, temporalCompleteness: "partial" });
    const none = await run("symbol-history", DOCS, { window: { from: { observedAt: T(1) }, through: { observedAt: T(3) } } });
    expect(none).toMatchObject({ satisfied: false, shortfalls: ["temporal"], temporalCompleteness: "insufficient" });
    const disjoint = await run("file-history", tree("src/"));
    expect(disjoint).toEqual({ status: "none" });
  });

  it("does not satisfy a windowed feature when the window cannot be ordered", async () => {
    await make(DOCS, cov({ from: { commit: "a" }, through: { commit: "b" } }));
    const r = await run("symbol-history", DOCS, { window: { from: { commit: "x" }, through: { commit: "y" } } });
    expect(r).toMatchObject({ satisfied: false, shortfalls: ["temporal"], temporalCompleteness: "unknown" });
  });

  it("refuses a window on a full-history feature", async () => {
    await make(ALL);
    await expect(run("dead-symbol", ALL, { window: { from: { observedAt: T(1) } } })).rejects.toThrow(/window/);
  });

  it("keeps a paused binding readable and stale, judged from frozen coverage", async () => {
    const b = await make(ALL);
    await open().bindings.pause(b.key);
    expect(await run("dead-symbol", ALL)).toMatchObject({ status: "assessed", stale: true, satisfied: true });
  });

  it("never merges ambiguous bindings and is never satisfied", async () => {
    await make(tree("", "docs/**", "src/**"));
    await make(tree("", "docs/**", "test/**"));
    const r = await run("symbol-history", DOCS);
    expect(r.status).toBe("ambiguous");
    expect(r).not.toHaveProperty("satisfied");
    expect(r).not.toHaveProperty("requirement");
  });

  it("passes through none and hidden bindings unsatisfied", async () => {
    expect(await run("dead-symbol", ALL)).toEqual({ status: "none" });
    await make(ALL);
    const hidden = await assessFeature(open(() => false).assessor, { feature: "dead-symbol", workspaceId: ws, scope: ALL });
    expect(hidden).toEqual({ status: "none" });
  });

  it("returns only protected output fields with string identifiers", async () => {
    await make(ALL);
    const r = await run("dead-symbol", ALL);
    expect(Object.keys(r).sort()).toEqual(["coverage", "requirement", "rule", "satisfied", "scopeCompleteness", "shortfalls", "stale", "status", "temporalCompleteness"]);
    const req = (r as unknown as { requirement: Record<string, unknown> }).requirement;
    expect(Object.keys(req).sort()).toEqual(["feature", "minSpatial", "minTemporal", "spatialClaim", "temporalClaim"]);
    for (const v of Object.values(req)) expect(typeof v).toBe("string");
  });

  it("refuses unknown request fields, claim overrides and non-string identifiers", async () => {
    await make(ALL);
    await expect(run("dead-symbol", ALL, { extra: 1 })).rejects.toThrow(/Unknown/);
    await expect(run("dead-symbol", ALL, { claim: "restrictable" })).rejects.toThrow(/Unknown/);
    await expect(run("dead-symbol", ALL, { temporal: { claim: "windowed" } })).rejects.toThrow(/Unknown/);
    await expect(run("bogus", ALL)).rejects.toThrow(/feature/);
    await expect(run("dead-symbol", ALL, { workspaceId: 5 })).rejects.toThrow(/workspaceId/);
    await expect(run("dead-symbol", ALL, { historyBindingId: 5 })).rejects.toThrow(/historyBindingId/);
    await expect(run("dead-symbol", ALL, { trackingScopeId: {} })).rejects.toThrow(/trackingScopeId/);
  });

  it("survives restart and stays stable under concurrent assess, pause and coverage update", async () => {
    const b = await make(ALL);
    const writers = Promise.all([
      open().bindings.pause(b.key),
      open().bindings.update(b.key, {
        watermark: { observedAt: new Date(nowMs).toISOString(), commit: "def456" },
        coverage: cov({ through: { observedAt: T(25) } }),
      }).catch(() => undefined),
    ]);
    const readers = await Promise.all(Array.from({ length: 20 }, () => run("dead-symbol", ALL)));
    await writers;
    for (const r of readers) expect(r).toMatchObject({ status: "assessed", satisfied: true });
    expect(await run("dead-symbol", ALL)).toMatchObject({ satisfied: true, stale: true });
  });
});
