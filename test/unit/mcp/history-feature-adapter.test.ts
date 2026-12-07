import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { getMcpOutputSchema } from "../../../src/contracts/output-schemas.js";
import type { McpToolName } from "../../../src/contracts/capabilities.js";
import { createHistoryBindingService, type HistoryBindingInput, type HistoryCoverage } from "../../../src/mcp/history-binding.js";
import { createBindingSelector, type BindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { guardHistoryFeature, type HistoryFeatureSource } from "../../../src/mcp/history-feature-adapter.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import type { ToolContext, ToolDefinition } from "../../../src/mcp/context.js";
import { deadSymbolsTool } from "../../../src/mcp/tools/dead-symbols.js";
import { structuralChurnTool } from "../../../src/mcp/tools/structural-churn.js";
import { structuralLogTool } from "../../../src/mcp/tools/structural-log.js";
import { structuralBlameTool } from "../../../src/mcp/tools/structural-blame.js";

vi.mock("../../../src/warp/warp-structural-churn.js", () => ({ structuralChurnFromGraph: vi.fn(async () => ({ entries: [], totalSymbols: 0, totalCommitsAnalyzed: 0, summary: "s" })) }));
vi.mock("../../../src/warp/warp-structural-log.js", () => ({ structuralLogFromGraph: vi.fn(async () => []) }));
vi.mock("../../../src/warp/warp-structural-blame.js", () => ({
  structuralBlameFromGraph: vi.fn(async () => ({ symbol: "f", filePath: "a.ts", changeCount: 0, createdInCommit: null, lastSignatureChange: null, referenceCount: 0, history: [] })),
}));

const T = (day: number) => `2026-06-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const cov = (over: Partial<HistoryCoverage> = {}): HistoryCoverage => ({ basis: "git-history", through: { observedAt: T(20) }, continuity: "continuous", ...over });

describe("historical feature adapters", () => {
  let root: string;
  let storeRoot: string;
  const ws = generateTypedId("workspace");
  const nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  const tree = (r: string, ...include: string[]) => ({ root: r, include: include.length > 0 ? include : ["**/*"], exclude: [] as string[] });
  const DOCS = tree("docs/");
  const ALL = tree("");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-hfa-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const open = () => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    return { bindings, selector: createBindingSelector(repos, bindings) };
  };
  const make = async (scope: HistoryBindingInput["scope"], coverage: HistoryCoverage = cov()) => {
    const input: HistoryBindingInput = {
      historyBindingId: generateTypedId("historyBinding"), historyStoreId: generateTypedId("historyStore"),
      workspaceId: ws, incarnationId: generateTypedId("incarnation"), trackingScopeId: generateTypedId("trackingScope"),
      scope, storage: "graft-managed", provider: { kind: "echo-native", adapter: "echo" },
      watermark: { observedAt: T(18), commit: "abc123", sequence: 7 }, coverage,
      trackingAuthorizationRef: "ta_456", consentAuthorityRecordId: generateTypedId("consentAuthority"),
    };
    await open().bindings.activate(input);
    return { input, key: { workspaceId: ws, historyBindingId: input.historyBindingId } };
  };
  const source = (scope: unknown, selector: BindingSelector = open().selector): HistoryFeatureSource => ({ selector, workspaceId: ws, scope });

  interface Probe { readonly ctx: ToolContext; readonly reads: { count: number }; }
  const probe = (src: HistoryFeatureSource | undefined): Probe => {
    const reads = { count: 0 };
    const ctx = {
      respond: (_tool: string, data: Record<string, unknown>) => data,
      recordFootprint: () => undefined,
      getWarp: async () => { reads.count += 1; return {}; },
      getStructuralReadingPort: () => ({
        findDeadSymbols: async () => {
          reads.count += 1;
          return { payload: { symbols: [], currentTreeCoverage: undefined, history: undefined }, residualPosture: "complete" };
        },
      }),
      ...(src === undefined ? {} : { getHistoryFeatureSource: () => src }),
    } as unknown as ToolContext;
    return { ctx, reads };
  };
  const call = async (tool: ToolDefinition, args: Record<string, unknown>, p: Probe) =>
    (await tool.createHandler()(args, p.ctx)) as unknown as Record<string, unknown>;

  const TOOLS: ReadonlyArray<readonly [ToolDefinition, Record<string, unknown>, string]> = [
    [deadSymbolsTool, {}, "dead-symbol"],
    [structuralChurnTool, {}, "structural-churn"],
    [structuralLogTool, {}, "file-history"],
    [structuralBlameTool, { symbol: "f" }, "symbol-history"],
  ];

  const validates = (tool: ToolDefinition, body: Record<string, unknown>): boolean => {
    const schema = getMcpOutputSchema(tool.name) as unknown as { options?: { omit(k: object): { safeParse(v: unknown): { success: boolean } } }[]; omit?: (k: object) => { safeParse(v: unknown): { success: boolean } } };
    const drop = { _schema: true, _receipt: true, _workspace: true, tripwire: true };
    const options = schema.options ?? [schema as { omit(k: object): { safeParse(v: unknown): { success: boolean } } }];
    return options.some((o) => o.omit(drop).safeParse(body).success);
  };

  it("refuses a docs-only binding for dead-symbols and never runs the reader", async () => {
    await make(DOCS);
    const p = probe(source(DOCS));
    const out = await call(deadSymbolsTool, {}, p);
    expect(out).toMatchObject({ error: "INSUFFICIENT_HISTORY_COVERAGE", feature: "dead-symbol", historyEvidence: { outcome: "assessed", satisfied: false, shortfalls: ["spatial"] } });
    expect(out).not.toHaveProperty("symbols");
    expect(p.reads.count).toBe(0);
    expect(validates(deadSymbolsTool, out)).toBe(true);
  });

  it("answers dead-symbols on a whole-workspace continuous binding with evidence", async () => {
    await make(ALL);
    const p = probe(source(ALL));
    const out = await call(deadSymbolsTool, {}, p);
    expect(out).toMatchObject({ total: 0, historyEvidence: { outcome: "assessed", satisfied: true, freshness: "unverified" } });
    expect(p.reads.count).toBe(1);
    expect(validates(deadSymbolsTool, out)).toBe(true);
  });

  it("answers from a paused binding with frozen evidence", async () => {
    const b = await make(ALL);
    await open().bindings.pause(b.key);
    const out = await call(deadSymbolsTool, {}, probe(source(ALL)));
    expect(out).toMatchObject({ historyEvidence: { freshness: "frozen", lifecycle: "paused", pauseReason: "operator" } });
  });

  it("adapts churn, log and blame through the same guard", async () => {
    await make(ALL);
    for (const [tool, args, feature] of TOOLS.slice(1)) {
      const p = probe(source(ALL));
      const out = await call(tool, args, p);
      expect(out["historyEvidence"], tool.name).toMatchObject({ feature, outcome: "assessed", satisfied: true });
      expect(validates(tool, out), tool.name).toBe(true);
    }
  });

  it("refuses churn on a gapped binding for its complete need, without reading", async () => {
    await make(ALL, cov({ continuity: "gapped" }));
    const p = probe(source(ALL));
    const out = await call(structuralChurnTool, {}, p);
    expect(out).toMatchObject({ error: "INSUFFICIENT_HISTORY_COVERAGE", historyEvidence: { shortfalls: ["temporal"], gaps: "present" } });
    expect(p.reads.count).toBe(0);
    expect(validates(structuralChurnTool, out)).toBe(true);
  });

  it("refuses ambiguous overlapping bindings without merging them", async () => {
    await make(tree("", "docs/**", "src/**"));
    await make(tree("", "docs/**", "lib/**"));
    for (const [tool, args] of TOOLS) {
      const p = probe(source(tree("", "docs/**")));
      const out = await call(tool, args, p);
      expect(out, tool.name).toMatchObject({ error: "HISTORY_BINDING_AMBIGUOUS", historyEvidence: { outcome: "ambiguous" } });
      expect((out["historyEvidence"] as { candidates: unknown[] }).candidates).toHaveLength(2);
      expect(p.reads.count).toBe(0);
      expect(validates(tool, out), tool.name).toBe(true);
    }
  });

  it("refuses when tracking is absent, unavailable or corrupt", async () => {
    const none = probe(source(ALL));
    expect(await call(deadSymbolsTool, {}, none)).toMatchObject({ error: "WORKSPACE_TRACKING_REQUIRED" });
    const b = await make(ALL);
    await open().bindings.markUnavailable(b.key);
    expect(await call(deadSymbolsTool, {}, probe(source(ALL)))).toMatchObject({ error: "HISTORY_UNAVAILABLE" });
    await open().bindings.markCorrupt(b.key);
    const p = probe(source(ALL));
    const out = await call(deadSymbolsTool, {}, p);
    expect(out).toMatchObject({ error: "HISTORY_CORRUPT" });
    expect(out["historyEvidence"]).not.toHaveProperty("watermark");
    expect(p.reads.count + none.reads.count).toBe(0);
  });

  it("keeps legacy behavior and adds no evidence when no source is wired", async () => {
    const p = probe(undefined);
    const out = await call(deadSymbolsTool, {}, p);
    expect(out).not.toHaveProperty("historyEvidence");
    expect(out).not.toHaveProperty("error");
    expect(p.reads.count).toBe(1);
  });

  it("refuses a record read under another workspace's key", async () => {
    await make(ALL);
    const lying: BindingSelector = {
      async select(r) {
        const sel = await open().selector.select(r);
        return sel.status === "selected" ? { ...sel, binding: { ...sel.binding, workspaceId: generateTypedId("workspace") } } : sel;
      },
    };
    const p = probe(source(ALL, lying));
    expect(await call(deadSymbolsTool, {}, p)).toMatchObject({ error: "HISTORY_CORRUPT" });
    expect(p.reads.count).toBe(0);
  });

  it("emits only protected fields and echoes nothing from the stored binding", async () => {
    await make(ALL);
    const leaky: BindingSelector = {
      async select(r) {
        const sel = await open().selector.select(r);
        return sel.status === "selected" ? { ...sel, binding: { ...sel.binding, secretPath: "/home/x" } as typeof sel.binding } : sel;
      },
    };
    const out = await call(deadSymbolsTool, {}, probe(source(ALL, leaky)));
    expect(JSON.stringify(out)).not.toMatch(/secretPath|\/home\/x/);
    expect(Object.keys(out["historyEvidence"] as object).sort()).toEqual([
      "coverage", "feature", "freshness", "gaps", "historyBindingId", "kind", "lifecycle", "outcome", "rule", "satisfied", "schemaVersion",
      "scopeCompleteness", "shortfalls", "temporalCompleteness", "trackingScopeId", "watermark",
    ]);
  });

  describe("guard source validation", () => {
    it("refuses a source whose identifier is a getter, inherited or not a string", async () => {
      const sel = open().selector;
      let reads = 0;
      const getter = { selector: sel, scope: ALL, get workspaceId() { reads += 1; return ws; } };
      await expect(guardHistoryFeature(getter as never, "dead-symbol")).rejects.toThrow();
      const inherited = Object.create({ workspaceId: ws }) as Record<string, unknown>;
      Object.assign(inherited, { selector: sel, scope: ALL });
      await expect(guardHistoryFeature(inherited as never, "dead-symbol")).rejects.toThrow();
      await expect(guardHistoryFeature({ selector: sel, scope: ALL, workspaceId: 7 } as never, "dead-symbol")).rejects.toThrow();
      await expect(guardHistoryFeature({ selector: sel, scope: ALL, workspaceId: ws, extra: 1 } as never, "dead-symbol")).rejects.toThrow();
      expect(reads).toBe(0);
    });

    it("reads the source once and survives later mutation", async () => {
      await make(ALL);
      const src = { selector: open().selector, workspaceId: ws, scope: structuredClone(ALL) };
      const pending = guardHistoryFeature(src, "dead-symbol");
      src.scope.include = [];
      src.workspaceId = generateTypedId("workspace");
      expect((await pending).status).toBe("proceed");
    });

    it("rejects an unknown feature", async () => {
      await expect(guardHistoryFeature(source(ALL), "nope" as never)).rejects.toThrow();
    });

    it("is unmanaged without a source", async () => {
      expect(await guardHistoryFeature(undefined, "dead-symbol")).toEqual({ status: "unmanaged" });
    });
  });
});
