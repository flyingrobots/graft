import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput, type HistoryCoverage } from "../../../src/mcp/history-binding.js";
import { createBindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { createSelectionAssessor } from "../../../src/mcp/history-scope-completeness.js";
import { assessTemporal } from "../../../src/mcp/history-temporal-coverage.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

const T = (day: number) => `2026-06-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const cov = (over: Partial<HistoryCoverage> = {}): HistoryCoverage => ({
  basis: "git-history", through: { observedAt: T(20) }, continuity: "continuous", ...over,
});
const full = (coverage: HistoryCoverage) => assessTemporal({ coverage, claim: "full-history" });
const win = (coverage: HistoryCoverage, from?: string, through?: string) =>
  assessTemporal({
    coverage, claim: "windowed",
    ...(from === undefined ? {} : { from: { observedAt: from } }),
    ...(through === undefined ? {} : { through: { observedAt: through } }),
  });

describe("assessTemporal full-history claims", () => {
  it("is complete only for continuous coverage from the beginning", () => {
    expect(full(cov())).toBe("complete");
  });
  it("is partial when coverage starts after the beginning of history", () => {
    expect(full(cov({ from: { commit: "base123" } }))).toBe("partial");
  });
  it("is partial when gapped, unknown when continuity is unknown", () => {
    expect(full(cov({ continuity: "gapped" }))).toBe("partial");
    expect(full(cov({ continuity: "unknown" }))).toBe("unknown");
  });
  it("is unknown without a known through point", () => {
    expect(full({ basis: "observed-events", continuity: "continuous" })).toBe("unknown");
  });
});

describe("assessTemporal windowed claims", () => {
  const c = cov({ from: { observedAt: T(5) }, through: { observedAt: T(20) } });
  it("is complete inside coverage, including the edges", () => {
    expect(win(c, T(6), T(19))).toBe("complete");
    expect(win(c, T(5), T(20))).toBe("complete");
  });
  it("is partial for an overlapping window", () => {
    expect(win(c, T(1), T(10))).toBe("partial");
    expect(win(c, T(10), T(25))).toBe("partial");
  });
  it("is insufficient for a disjoint window", () => {
    expect(win(c, T(1), T(4))).toBe("insufficient");
    expect(win(c, T(21), T(25))).toBe("insufficient");
  });
  it("is unknown when points cannot be ordered", () => {
    expect(assessTemporal({ coverage: c, claim: "windowed", from: { commit: "abc" }, through: { commit: "def" } })).toBe("unknown");
  });
  it("orders equal commits as equal and no others", () => {
    const byCommit = cov({ from: { commit: "a" }, through: { commit: "b" } });
    expect(assessTemporal({ coverage: byCommit, claim: "windowed", from: { commit: "a" }, through: { commit: "b" } })).toBe("complete");
    expect(assessTemporal({ coverage: byCommit, claim: "windowed", from: { commit: "x" }, through: { commit: "b" } })).toBe("unknown");
  });
  it("treats a missing request from as the beginning of history", () => {
    expect(win(c, undefined, T(10))).toBe("partial");
    expect(win(cov({ through: { observedAt: T(20) } }), undefined, T(10))).toBe("complete");
  });
  it("never reports complete for gapped or unknown continuity", () => {
    expect(win({ ...c, continuity: "gapped" }, T(6), T(19))).toBe("partial");
    expect(win({ ...c, continuity: "unknown" }, T(6), T(19))).toBe("unknown");
  });
});

describe("assessTemporal request validation", () => {
  it("refuses unknown fields, unknown claims and malformed points", () => {
    expect(() => assessTemporal({ coverage: cov(), claim: "full-history", extra: 1 } as never)).toThrow(/Unknown/);
    expect(() => assessTemporal({ coverage: cov(), claim: "bogus" } as never)).toThrow(/claim/);
    expect(() => assessTemporal({ coverage: cov(), claim: "windowed", from: { observedAt: 5 } } as never)).toThrow(/point/);
    expect(() => assessTemporal({ coverage: cov(), claim: "windowed", from: { commit: 7 } } as never)).toThrow(/point/);
    expect(() => assessTemporal({ coverage: cov(), claim: "windowed", from: { observedAt: "yesterday" } } as never)).toThrow(/point/);
    expect(() => assessTemporal({ coverage: cov(), claim: "windowed", from: { observedAt: T(1), extra: "x" } } as never)).toThrow(/point/);
    expect(() => assessTemporal({ coverage: cov(), claim: "windowed", from: {} } as never)).toThrow(/point/);
  });
  it("refuses a window that ends before it starts", () => {
    expect(() => win(cov(), T(10), T(5))).toThrow(/window/);
  });
  it("refuses a window on a full-history claim", () => {
    expect(() => assessTemporal({ coverage: cov(), claim: "full-history", from: { observedAt: T(1) } } as never)).toThrow(/Unknown|window/);
  });
});

describe("selection assessor temporal coverage", () => {
  let root: string;
  let storeRoot: string;
  const ws = generateTypedId("workspace");
  const nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  const tree = (r: string, ...include: string[]) => ({ root: r, include: include.length > 0 ? include : ["**/*"], exclude: [] as string[] });
  const DOCS = tree("docs/");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-htc-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const open = () => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    return { bindings, assessor: createSelectionAssessor(createBindingSelector(repos, bindings)) };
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
    return { input, key: { workspaceId: ws, historyBindingId: input.historyBindingId } };
  };
  const run = (scope: unknown, extra: Record<string, unknown> = {}) =>
    open().assessor.assess({ workspaceId: ws, scope, claim: "restrictable", ...extra } as never);

  it("reports temporal completeness and the binding coverage beside scope", async () => {
    await make(DOCS);
    const r = await run(DOCS);
    expect(r).toMatchObject({
      status: "assessed", scopeCompleteness: "complete", temporalCompleteness: "complete",
      coverage: { basis: "git-history", through: { observedAt: T(20) }, continuity: "continuous" },
    });
  });

  it("keeps spatial and temporal results independent", async () => {
    await make(DOCS, cov({ continuity: "gapped" }));
    expect(await run(DOCS)).toMatchObject({ scopeCompleteness: "complete", temporalCompleteness: "partial" });
    await fs.promises.rm(storeRoot, { recursive: true, force: true });
    await make(DOCS, cov({ from: { commit: "base123" } }));
    expect(await run(DOCS, { claim: "whole-workspace" })).toMatchObject({ scopeCompleteness: "insufficient", temporalCompleteness: "partial" });
  });

  it("answers a windowed claim from the selected binding", async () => {
    await make(DOCS, cov({ from: { observedAt: T(5) } }));
    expect(await run(DOCS, { temporal: { claim: "windowed", from: { observedAt: T(6) }, through: { observedAt: T(10) } } }))
      .toMatchObject({ temporalCompleteness: "complete" });
    expect(await run(DOCS, { temporal: { claim: "windowed", from: { observedAt: T(1) }, through: { observedAt: T(10) } } }))
      .toMatchObject({ temporalCompleteness: "partial" });
  });

  it("defaults to the strictest full-history reading", async () => {
    await make(DOCS, cov({ from: { observedAt: T(5) } }));
    expect(await run(DOCS)).toMatchObject({ temporalCompleteness: "partial" });
  });

  it("keeps a paused binding readable, assessed and stale", async () => {
    const b = await make(DOCS);
    await open().bindings.pause(b.key);
    expect(await run(DOCS)).toMatchObject({ status: "assessed", stale: true, temporalCompleteness: "complete" });
  });

  it("never merges ambiguous bindings and returns no completeness", async () => {
    await make(tree("", "docs/**", "src/**"));
    await make(tree("", "docs/**", "test/**"), cov({ continuity: "gapped" }));
    const r = await run(DOCS);
    expect(r.status).toBe("ambiguous");
    expect(r).not.toHaveProperty("temporalCompleteness");
    expect(r).not.toHaveProperty("coverage");
  });

  it("returns only the protected output fields with string identifiers", async () => {
    await make(DOCS, cov({ from: { commit: "base123", observedAt: T(5) } }));
    const r = await run(DOCS);
    expect(Object.keys(r).sort()).toEqual(["coverage", "rule", "scopeCompleteness", "stale", "status", "temporalCompleteness"]);
    const coverage = (r as unknown as { coverage: Record<string, unknown> }).coverage;
    expect(Object.keys(coverage).sort()).toEqual(["basis", "continuity", "from", "through"]);
    for (const point of [coverage["from"], coverage["through"]] as Record<string, unknown>[]) {
      for (const v of Object.values(point)) expect(typeof v).toBe("string");
    }
  });

  it("refuses unknown temporal fields and malformed points", async () => {
    await make(DOCS);
    await expect(run(DOCS, { temporal: { claim: "windowed", extra: 1 } })).rejects.toThrow(/Unknown/);
    await expect(run(DOCS, { temporal: { claim: "windowed", from: { commit: 9 } } })).rejects.toThrow(/point/);
  });

  it("does not leak coverage of an unseen binding", async () => {
    await make(DOCS);
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    const hidden = createSelectionAssessor(createBindingSelector(repos, bindings, { canSee: () => false }));
    const r = await hidden.assess({ workspaceId: ws, scope: DOCS, claim: "restrictable" });
    expect(r).toEqual({ status: "none" });
  });

  it("survives restart and stays stable under concurrent assess, pause and coverage update", async () => {
    const b = await make(DOCS);
    const before = await run(DOCS);
    const writers = Promise.all([
      open().bindings.pause(b.key),
      open().bindings.update(b.key, {
        watermark: { observedAt: new Date(nowMs).toISOString(), commit: "def456" },
        coverage: cov({ through: { observedAt: T(25) } }),
      }).catch(() => undefined),
    ]);
    const readers = await Promise.all(Array.from({ length: 20 }, () => run(DOCS)));
    await writers;
    for (const r of readers) {
      expect(r).toMatchObject({ status: "assessed", temporalCompleteness: "complete" });
      expect((r as unknown as { coverage: { through: { observedAt: string } } }).coverage.through.observedAt).toMatch(/^2026-06-(20|25)T/);
    }
    expect(before).toMatchObject({ stale: false });
    expect(await run(DOCS)).toMatchObject({ temporalCompleteness: "complete", stale: true });
  });
});
