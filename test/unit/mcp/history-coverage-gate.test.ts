import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput, type HistoryCoverage } from "../../../src/mcp/history-binding.js";
import { createBindingSelector, type BindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { requireFeatureCoverage } from "../../../src/mcp/history-coverage-gate.js";
import { createSelectionAssessor, type SelectionAssessor } from "../../../src/mcp/history-scope-completeness.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

const T = (day: number) => `2026-06-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const cov = (over: Partial<HistoryCoverage> = {}): HistoryCoverage => ({
  basis: "git-history", through: { observedAt: T(20) }, continuity: "continuous", ...over,
});

describe("requireFeatureCoverage", () => {
  let root: string;
  let storeRoot: string;
  const ws = generateTypedId("workspace");
  const nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  const tree = (r: string, ...include: string[]) => ({ root: r, include: include.length > 0 ? include : ["**/*"], exclude: [] as string[] });
  const DOCS = tree("docs/");
  const ALL = tree("");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-hcg-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const open = () => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    return { bindings, repos, selector: createBindingSelector(repos, bindings) };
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
  const gate = (feature: string, scope: unknown, extra: Record<string, unknown> = {}, assessor?: SelectionAssessor) =>
    requireFeatureCoverage(assessor ?? createSelectionAssessor(open().selector), { feature, workspaceId: ws, scope, ...extra } as never);

  it("refuses a docs-only dead-symbol claim with INSUFFICIENT_HISTORY_COVERAGE", async () => {
    await make(DOCS);
    const r = await gate("dead-symbol", DOCS);
    expect(r).toMatchObject({ status: "error", code: "INSUFFICIENT_HISTORY_COVERAGE", feature: "dead-symbol", shortfalls: ["spatial"], scopeCompleteness: "insufficient" });
    expect(r.status).not.toBe("covered");
  });

  it("refuses gapped, unknown and late-starting continuity for a complete need", async () => {
    for (const over of [{ continuity: "gapped" }, { continuity: "unknown" }, { from: { commit: "base123" } }] as Partial<HistoryCoverage>[]) {
      await fs.promises.rm(storeRoot, { recursive: true, force: true });
      await make(ALL, cov(over));
      expect(await gate("dead-symbol", ALL)).toMatchObject({ status: "error", code: "INSUFFICIENT_HISTORY_COVERAGE", shortfalls: ["temporal"] });
    }
  });

  it("covers sufficient history and a sufficient paused binding, the latter stale", async () => {
    const b = await make(ALL);
    expect(await gate("dead-symbol", ALL)).toMatchObject({ status: "covered", assessment: { satisfied: true, stale: false } });
    await open().bindings.pause(b.key);
    expect(await gate("dead-symbol", ALL)).toMatchObject({ status: "covered", assessment: { satisfied: true, stale: true } });
  });

  it("accepts partial coverage for a windowed feature and refuses insufficient", async () => {
    await make(DOCS, cov({ from: { observedAt: T(5) } }));
    expect((await gate("symbol-history", DOCS, { window: { from: { observedAt: T(1) }, through: { observedAt: T(10) } } })).status).toBe("covered");
    expect(await gate("symbol-history", DOCS, { window: { from: { observedAt: T(1) }, through: { observedAt: T(3) } } }))
      .toMatchObject({ status: "error", code: "INSUFFICIENT_HISTORY_COVERAGE", shortfalls: ["temporal"] });
  });

  it("reports ambiguous candidates and never merges them", async () => {
    const a = await make(tree("", "docs/**", "src/**"));
    const b = await make(tree("", "docs/**", "test/**"));
    const r = await gate("symbol-history", DOCS);
    expect(r).toMatchObject({ status: "error", code: "HISTORY_BINDING_AMBIGUOUS" });
    const ids = (r as unknown as { candidates: { historyBindingId: string }[] }).candidates.map((c) => c.historyBindingId).sort();
    expect(ids).toEqual([a.key.historyBindingId, b.key.historyBindingId].sort());
  });

  it("maps none to WORKSPACE_TRACKING_REQUIRED", async () => {
    expect(await gate("dead-symbol", ALL)).toEqual({ status: "error", code: "WORKSPACE_TRACKING_REQUIRED" });
  });

  it("maps unavailable and corrupt selections to their codes", async () => {
    for (const code of ["HISTORY_UNAVAILABLE", "HISTORY_CORRUPT"] as const) {
      const selector: BindingSelector = { select: () => Promise.resolve({ status: "unavailable", code }) };
      expect(await gate("dead-symbol", ALL, {}, createSelectionAssessor(selector))).toEqual({ status: "error", code });
    }
  });

  it("fails closed when the binding record is quarantined", async () => {
    await make(ALL);
    const dir = path.join(storeRoot);
    const files: string[] = [];
    const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(dir);
    const rec = files.filter((f) => f.includes("historyBinding") || f.includes("hb_"));
    expect(rec.length).toBeGreaterThan(0);
    for (const f of rec) fs.writeFileSync(f, "{corrupt");
    const r = await gate("dead-symbol", ALL);
    expect(r.status).toBe("error");
    expect(r).not.toHaveProperty("assessment");
  });

  it("projects only protected fields and ignores extras from the assessor", async () => {
    await make(DOCS);
    const real = createSelectionAssessor(open().selector);
    const noisy: SelectionAssessor = {
      async assess(req) {
        const a = await real.assess(req);
        return { ...a, leaked: "x", coverage: { ...(a as { coverage: object }).coverage, secret: 1 } } as never;
      },
    };
    const r = await gate("dead-symbol", DOCS, {}, noisy);
    expect(Object.keys(r).sort()).toEqual(["code", "coverage", "feature", "scopeCompleteness", "shortfalls", "stale", "status", "temporalCompleteness"].sort());
    expect(Object.keys((r as unknown as { coverage: object }).coverage).sort()).toEqual(["basis", "continuity", "through"]);
    expect(Object.getPrototypeOf(r)).toBe(Object.prototype);
    expect(typeof (r as unknown as { feature: unknown }).feature).toBe("string");
  });

  it("projects a covered assessment to named fields and drops assessor extras", async () => {
    await make(ALL);
    const real = createSelectionAssessor(open().selector);
    const noisy: SelectionAssessor = {
      async assess(req) {
        const a = await real.assess(req);
        return { ...a, leaked: "x", coverage: { ...(a as { coverage: object }).coverage, secret: 1 } } as never;
      },
    };
    const r = await gate("dead-symbol", ALL, {}, noisy);
    expect(r.status).toBe("covered");
    const assessment = (r as unknown as { assessment: Record<string, unknown> }).assessment;
    expect(assessment).not.toHaveProperty("leaked");
    expect(assessment["coverage"]).not.toHaveProperty("secret");
    expect(Object.getPrototypeOf(assessment)).toBe(Object.prototype);
    expect(assessment).toMatchObject({ satisfied: true, shortfalls: [], stale: false, scopeCompleteness: "complete", temporalCompleteness: "complete" });
  });

  it("marks an insufficient paused binding stale in the error", async () => {
    const b = await make(DOCS);
    await open().bindings.pause(b.key);
    expect(await gate("dead-symbol", DOCS)).toMatchObject({ status: "error", code: "INSUFFICIENT_HISTORY_COVERAGE", stale: true });
  });

  it("refuses unknown fields, unknown features and non-string identifiers", async () => {
    await make(ALL);
    await expect(gate("dead-symbol", ALL, { extra: 1 })).rejects.toThrow(/Unknown/);
    await expect(gate("bogus", ALL)).rejects.toThrow(/feature/);
    await expect(gate("toString", ALL)).rejects.toThrow(/feature/);
    await expect(gate("dead-symbol", ALL, { workspaceId: 5 })).rejects.toThrow(/workspaceId/);
  });

  it("is stable across restart and concurrent gate, pause and update", async () => {
    const b = await make(ALL);
    const writers = Promise.all([
      open().bindings.pause(b.key),
      open().bindings.update(b.key, { watermark: { observedAt: new Date(nowMs).toISOString(), commit: "def456" }, coverage: cov({ through: { observedAt: T(25) } }) }).catch(() => undefined),
    ]);
    const readers = await Promise.all(Array.from({ length: 20 }, () => gate("dead-symbol", ALL)));
    await writers;
    for (const r of readers) expect(r).toMatchObject({ status: "covered" });
    expect(await gate("dead-symbol", ALL)).toMatchObject({ status: "covered", assessment: { stale: true } });
  });
});
