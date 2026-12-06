import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBinding, type HistoryBindingInput, type HistoryCoverage } from "../../../src/mcp/history-binding.js";
import { createBindingSelector, type BindingSelection, type BindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { createHistoryEvidenceBuilder } from "../../../src/mcp/history-evidence-receipt.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

const T = (day: number) => `2026-06-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const cov = (over: Partial<HistoryCoverage> = {}): HistoryCoverage => ({
  basis: "git-history", through: { observedAt: T(20) }, continuity: "continuous", ...over,
});
const ASSESSED_KEYS = [
  "coverage", "feature", "gaps", "historyBindingId", "kind", "lifecycle", "outcome", "rule", "satisfied", "schemaVersion",
  "scopeCompleteness", "shortfalls", "temporalCompleteness", "trackingScopeId", "watermark", "freshness",
].sort();

describe("history evidence receipt", () => {
  let root: string;
  let storeRoot: string;
  const ws = generateTypedId("workspace");
  const nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  const tree = (r: string, ...include: string[]) => ({ root: r, include: include.length > 0 ? include : ["**/*"], exclude: [] as string[] });
  const DOCS = tree("docs/");
  const ALL = tree("");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-her-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const open = (wrap?: (s: BindingSelector) => BindingSelector) => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    const base = createBindingSelector(repos, bindings);
    return { bindings, builder: createHistoryEvidenceBuilder(wrap === undefined ? base : wrap(base)) };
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
  const build = (feature: string, scope: unknown, extra: Record<string, unknown> = {}, o = open()) =>
    o.builder.build({ feature, workspaceId: ws, scope, ...extra } as never);

  it("reports a paused binding as frozen with its watermark, binding id, reason and coverage", async () => {
    const b = await make(ALL);
    await open().bindings.pause(b.key);
    const e = await build("dead-symbol", ALL);
    expect(e).toMatchObject({
      kind: "history-evidence", schemaVersion: 1, outcome: "assessed", freshness: "frozen", lifecycle: "paused",
      pauseReason: "operator", historyBindingId: b.input.historyBindingId, trackingScopeId: b.input.trackingScopeId,
      watermark: { observedAt: T(18), commit: "abc123", sequence: 7 }, gaps: "none", satisfied: true,
      coverage: { basis: "git-history", through: { observedAt: T(20) }, continuity: "continuous" },
    });
  });

  it("never reports an active binding as current", async () => {
    await make(ALL);
    const e = await build("dead-symbol", ALL);
    expect(e).toMatchObject({ outcome: "assessed", freshness: "unverified", lifecycle: "active" });
    expect(JSON.stringify(e)).not.toMatch(/"current"|"fresh"/);
    expect(e).not.toHaveProperty("pauseReason");
  });

  it("maps continuity to gaps", async () => {
    await make(ALL, cov({ continuity: "gapped" }));
    expect(await build("symbol-history", ALL)).toMatchObject({ gaps: "present", temporalCompleteness: "partial" });
    await fs.promises.rm(storeRoot, { recursive: true, force: true });
    await make(ALL, cov({ continuity: "unknown" }));
    expect(await build("symbol-history", ALL)).toMatchObject({ gaps: "unknown" });
  });

  it("carries INSUFFICIENT_SCOPE for a docs-only dead-symbol claim", async () => {
    await make(DOCS);
    const e = await build("dead-symbol", DOCS);
    expect(e).toMatchObject({ outcome: "assessed", satisfied: false, shortfalls: ["spatial"], scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE" });
  });

  it("contains only protected fields", async () => {
    await make(ALL);
    const e = await build("dead-symbol", ALL);
    expect(Object.keys(e).sort()).toEqual(ASSESSED_KEYS);
    expect(Object.keys((e as { watermark: object }).watermark).sort()).toEqual(["commit", "observedAt", "sequence"]);
  });

  it("does not echo an unexpected field on the stored binding", async () => {
    const b = await make(ALL);
    const extra = (s: BindingSelector): BindingSelector => ({
      async select(r) {
        const sel = await s.select(r);
        if (sel.status !== "selected") return sel;
        return { ...sel, binding: { ...sel.binding, secretPath: "/home/x", watermark: { ...sel.binding.watermark, host: "/h" } } as HistoryBinding };
      },
    });
    const e = await build("dead-symbol", ALL, { historyBindingId: b.input.historyBindingId }, open(extra));
    expect(JSON.stringify(e)).not.toMatch(/secretPath|\/home\/x|"host"/);
  });

  it("does not echo an unexpected field on coverage from or through", async () => {
    const b = await make(ALL);
    const extra = (s: BindingSelector): BindingSelector => ({
      async select(r) {
        const sel = await s.select(r);
        if (sel.status !== "selected") return sel;
        const c = sel.binding.coverage as unknown as { from?: object; through: object };
        const coverage = { ...c, from: { observedAt: T(1), host: "/h1" }, through: { ...c.through, host: "/h2" } };
        return { ...sel, binding: { ...sel.binding, coverage } as unknown as HistoryBinding };
      },
    });
    const e = await build("dead-symbol", ALL, { historyBindingId: b.input.historyBindingId }, open(extra));
    expect(JSON.stringify(e)).not.toMatch(/\/h1|\/h2|"host"/);
  });

  it("refuses unavailable, corrupt and quarantined bindings with their code and no watermark", async () => {
    const b = await make(ALL);
    await open().bindings.markUnavailable(b.key);
    const un = await build("dead-symbol", ALL);
    expect(un).toEqual({ kind: "history-evidence", schemaVersion: 1, outcome: "unavailable", feature: "dead-symbol", code: "HISTORY_UNAVAILABLE" });
    await open().bindings.markCorrupt(b.key);
    expect(await build("dead-symbol", ALL)).toMatchObject({ outcome: "unavailable", code: "HISTORY_CORRUPT" });
    const q = await make(DOCS);
    fs.writeFileSync(path.join(storeRoot, "workspaces", ws, "history-bindings", `${q.input.historyBindingId}.json`), "{broken");
    const e = await build("symbol-history", DOCS, { historyBindingId: q.input.historyBindingId });
    expect(e).toMatchObject({ outcome: "unavailable", code: "HISTORY_CORRUPT" });
    for (const r of [un, e]) for (const k of ["watermark", "coverage", "historyBindingId", "satisfied"]) expect(r).not.toHaveProperty(k);
  });

  it("lists ambiguous candidates without merging", async () => {
    const a = await make(tree("", "docs/**", "src/**"));
    const c = await make(tree("", "docs/**", "test/**"));
    const e = await build("symbol-history", DOCS);
    expect(e).toMatchObject({ outcome: "ambiguous", code: "HISTORY_BINDING_AMBIGUOUS" });
    const ids = (e as unknown as { candidates: { historyBindingId: string }[] }).candidates.map((x) => x.historyBindingId).sort();
    expect(ids).toEqual([a.input.historyBindingId, c.input.historyBindingId].sort());
    for (const k of ["watermark", "coverage", "satisfied"]) expect(e).not.toHaveProperty(k);
  });

  it("reports tracking required when nothing is bound", async () => {
    expect(await build("dead-symbol", ALL)).toEqual({
      kind: "history-evidence", schemaVersion: 1, outcome: "none", feature: "dead-symbol", code: "WORKSPACE_TRACKING_REQUIRED",
    });
  });

  it("fails closed when the stored record does not match its key", async () => {
    const a = await make(ALL);
    const other = await make(DOCS);
    const swap = (s: BindingSelector): BindingSelector => ({
      async select(r) {
        const sel = await s.select({ ...r, historyBindingId: other.input.historyBindingId });
        return sel;
      },
    });
    const e = await build("symbol-history", DOCS, { historyBindingId: a.input.historyBindingId }, open(swap));
    expect(e).toMatchObject({ outcome: "unavailable", code: "HISTORY_CORRUPT" });
    const foreign = (s: BindingSelector): BindingSelector => ({
      async select(r) {
        const sel = await s.select(r);
        return sel.status === "selected" ? { ...sel, binding: { ...sel.binding, workspaceId: generateTypedId("workspace") } as HistoryBinding } : sel;
      },
    });
    expect(await build("dead-symbol", ALL, {}, open(foreign))).toMatchObject({ outcome: "unavailable", code: "HISTORY_CORRUPT" });
  });

  it("refuses unknown, inherited, non-string and accessor request fields", async () => {
    await make(ALL);
    const o = open();
    const base = { feature: "dead-symbol", workspaceId: ws, scope: ALL };
    await expect(o.builder.build({ ...base, extra: 1 } as never)).rejects.toThrow();
    await expect(o.builder.build({ ...base, workspaceId: 5 } as never)).rejects.toThrow();
    await expect(o.builder.build({ ...base, historyBindingId: 5 } as never)).rejects.toThrow();
    await expect(o.builder.build({ ...base, feature: "toString" } as never)).rejects.toThrow();
    await expect(o.builder.build(Object.create({ ...base }) as never)).rejects.toThrow();
    const proto = Object.create({ trackingScopeId: "x" }) as Record<string, unknown>;
    Object.assign(proto, base);
    await expect(o.builder.build(proto as never)).rejects.toThrow(/nherited/);
    const getter = { ...base };
    Object.defineProperty(getter, "scope", { enumerable: true, get: () => ALL });
    await expect(o.builder.build(getter as never)).rejects.toThrow();
    const nested = { ...base, scope: { ...ALL, include: Object.defineProperty([], "0", { enumerable: true, get: () => "**/*" }) } };
    await expect(o.builder.build(nested as never)).rejects.toThrow();
  });

  it("uses one snapshot of the request even if the caller mutates it mid-build", async () => {
    await make(ALL);
    const request = { feature: "dead-symbol", workspaceId: ws, scope: { ...ALL, include: [...ALL.include] } };
    const mutate = (s: BindingSelector): BindingSelector => ({
      async select(r) {
        request.feature = "bogus";
        request.scope.include.push("zzz/**");
        return s.select(r);
      },
    });
    const e = await open(mutate).builder.build(request as never);
    expect(e).toMatchObject({ outcome: "assessed", feature: "dead-symbol", satisfied: true });
  });

  it("is stable across a restart", async () => {
    const b = await make(ALL);
    await open().bindings.pause(b.key);
    const first = await build("dead-symbol", ALL);
    expect(await build("dead-symbol", ALL, {}, open())).toEqual(first);
  });

  it("reports the binding it assessed when a pause lands between selection and the build's end", async () => {
    const b = await make(ALL);
    let paused: Promise<void> | undefined;
    const seam = (s: BindingSelector): BindingSelector => ({
      async select(r) {
        const sel: BindingSelection = await s.select(r);
        paused = open().bindings.pause(b.key);
        await paused;
        return sel;
      },
    });
    const e = await build("dead-symbol", ALL, {}, open(seam));
    // Selection saw it active; the record reports exactly that state, not a mix.
    expect(e).toMatchObject({ outcome: "assessed", lifecycle: "active", freshness: "unverified" });
    expect(e).not.toHaveProperty("pauseReason");
    expect(await build("dead-symbol", ALL)).toMatchObject({ lifecycle: "paused", freshness: "frozen" });
  });

  it("keeps concurrent builds independent and consistent", async () => {
    const b = await make(ALL);
    await make(tree("", "docs/**", "src/**"));
    const o = open();
    await o.bindings.pause(b.key);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      build(i % 2 === 0 ? "dead-symbol" : "symbol-history", ALL, { historyBindingId: b.input.historyBindingId }, o)));
    for (const r of results) expect(r).toMatchObject({ outcome: "assessed", freshness: "frozen", historyBindingId: b.input.historyBindingId });
  });
});
