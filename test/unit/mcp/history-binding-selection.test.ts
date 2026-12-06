import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { createBindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

const tree = (root: string, ...include: string[]) => ({
  root, include: include.length > 0 ? include : ["**/*"], exclude: [] as string[],
});
const DOCS = tree("docs/");
const REPO = tree("");

describe("history binding selection", () => {
  let root: string;
  let storeRoot: string;
  let nowMs: number;
  const ws = generateTypedId("workspace");
  const iso = (ms: number) => new Date(ms).toISOString();

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-hbs-")));
    storeRoot = path.join(root, "home");
    nowMs = Date.parse("2026-06-19T00:00:00.000Z");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = (canSee?: () => boolean) => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    const selector = createBindingSelector(repos, bindings, canSee === undefined ? {} : { canSee });
    return { repos, bindings, selector };
  };

  const make = async (scope: HistoryBindingInput["scope"], over: Partial<HistoryBindingInput> = {}) => {
    const { bindings } = open();
    const input: HistoryBindingInput = {
      historyBindingId: generateTypedId("historyBinding"),
      historyStoreId: generateTypedId("historyStore"),
      workspaceId: ws,
      incarnationId: generateTypedId("incarnation"),
      trackingScopeId: generateTypedId("trackingScope"),
      scope,
      storage: "graft-managed",
      provider: { kind: "echo-native", adapter: "echo" },
      watermark: { observedAt: iso(nowMs), commit: "abc123" },
      coverage: { basis: "git-history", continuity: "continuous" },
      trackingAuthorizationRef: "ta_456",
      consentAuthorityRecordId: generateTypedId("consentAuthority"),
      ...over,
    };
    await bindings.activate(input);
    return { input, key: { workspaceId: ws, historyBindingId: input.historyBindingId } };
  };

  const select = (req: Record<string, unknown>) =>
    open().selector.select({ workspaceId: ws, ...req } as never);

  const selectedId = (r: Awaited<ReturnType<typeof select>>) =>
    r.status === "selected" ? r.binding.historyBindingId : undefined;

  it("accepts a repository-wide binding rooted at the workspace root and refuses an absolute root", async () => {
    const b = await make(REPO);
    expect((await open().bindings.query(b.key)).status).toBe("readable");
    await expect(make(tree("/etc/"))).rejects.toThrow(/scope/);
  });

  it("lets an explicit binding win over an exact and a superior candidate", async () => {
    const explicit = await make(tree("docs/guides/"));
    await make(DOCS);
    await make(REPO);
    const r = await select({ historyBindingId: explicit.input.historyBindingId, scope: DOCS });
    expect(r.status).toBe("selected");
    if (r.status !== "selected") return;
    expect(r.rule).toBe("explicit");
    expect(r.stale).toBe(false);
    expect(r.binding.historyBindingId).toBe(explicit.input.historyBindingId);
    expect(Object.keys(r).sort()).toEqual(["binding", "rule", "stale", "status"]);
  });

  it("returns none for an unknown or unauthorized explicit binding, never falling through", async () => {
    const b = await make(DOCS);
    expect((await select({ historyBindingId: generateTypedId("historyBinding"), scope: DOCS })).status).toBe("none");
    const hidden = await open(() => false).selector.select({ workspaceId: ws, historyBindingId: b.input.historyBindingId });
    expect(hidden).toEqual({ status: "none" });
  });

  it("enforces authority expiry on an explicit selection, marking it stale", async () => {
    const b = await make(DOCS, { authorityExpiresAt: iso(nowMs + 1000) });
    nowMs += 5000;
    const r = await select({ historyBindingId: b.input.historyBindingId });
    expect(r.status).toBe("selected");
    if (r.status !== "selected") return;
    expect(r.stale).toBe(true);
    expect(r.binding.pauseReason).toBe("authority-expired");
  });

  it("prefers an exact tracking scope over a superior binding", async () => {
    await make(REPO);
    const exact = await make(DOCS);
    const r = await select({ trackingScopeId: exact.input.trackingScopeId, scope: DOCS });
    expect(selectedId(r)).toBe(exact.input.historyBindingId);
    if (r.status === "selected") expect(r.rule).toBe("exact");
  });

  it("treats a provably equivalent scope as exact", async () => {
    await make(REPO);
    const exact = await make(tree("", "docs/**"));
    const r = await select({ scope: DOCS });
    expect(selectedId(r)).toBe(exact.input.historyBindingId);
    if (r.status === "selected") expect(r.rule).toBe("exact");
  });

  it("reports two exact bindings as ambiguous without merging them", async () => {
    const a = await make(DOCS);
    const b = await make(DOCS);
    const r = await select({ scope: DOCS });
    expect(r.status).toBe("ambiguous");
    if (r.status !== "ambiguous") return;
    expect(r.code).toBe("HISTORY_BINDING_AMBIGUOUS");
    expect(Object.keys(r).sort()).toEqual(["candidates", "code", "status"]);
    expect(r.candidates.map((c) => c.historyBindingId).sort())
      .toEqual([a.input.historyBindingId, b.input.historyBindingId].sort());
    for (const c of r.candidates) expect(Object.keys(c).sort()).toEqual(["historyBindingId", "trackingScopeId"]);
  });

  it("picks the uniquely narrowest superior binding", async () => {
    await make(REPO);
    const narrow = await make(DOCS);
    const r = await select({ scope: tree("docs/api/") });
    expect(selectedId(r)).toBe(narrow.input.historyBindingId);
    if (r.status === "selected") expect(r.rule).toBe("superior");
  });

  it("reports incomparable superior bindings as ambiguous", async () => {
    await make(DOCS);
    await make(tree("", "docs/api/**", "other/**"));
    const r = await select({ scope: tree("docs/api/") });
    expect(r.status).toBe("ambiguous");
  });

  it("never selects a docs-only binding for a repository-wide request", async () => {
    await make(DOCS);
    expect(await select({ scope: REPO })).toEqual({ status: "none" });
  });

  it("never treats an unprovable scope relation as a superior candidate", async () => {
    await make(tree("", "**/*.md"));
    expect(await select({ scope: DOCS })).toEqual({ status: "none" });
  });

  it("lists only candidates the session may see when ambiguous", async () => {
    const a = await make(DOCS);
    await make(DOCS);
    const r = await open((() => {
      let first = true;
      return () => { const v = first; first = false; return v; };
    })()).selector.select({ workspaceId: ws, scope: DOCS });
    expect(r.status).toBe("ambiguous");
    if (r.status !== "ambiguous") return;
    expect(r.candidates).toHaveLength(1);
    expect(a.input.historyBindingId).toBeTruthy();
    expect(JSON.stringify(r)).not.toContain("docs/");
  });

  it("selects a paused binding as readable but stale", async () => {
    const b = await make(DOCS);
    await open().bindings.pause(b.key);
    const r = await select({ scope: DOCS });
    expect(selectedId(r)).toBe(b.input.historyBindingId);
    if (r.status === "selected") {
      expect(r.stale).toBe(true);
      expect(r.binding.watermark.commit).toBe("abc123");
    }
  });

  it("refuses with HISTORY_UNAVAILABLE rather than falling back to a broader binding", async () => {
    await make(REPO);
    const b = await make(DOCS);
    await open().bindings.markUnavailable(b.key);
    const r = await select({ scope: DOCS });
    expect(r.status).toBe("unavailable");
    if (r.status === "unavailable") expect(r.code).toBe("HISTORY_UNAVAILABLE");
    await open().bindings.markCorrupt(b.key);
    expect((await select({ scope: DOCS })).status).toBe("unavailable");
  });

  it("fails closed when a binding record is quarantined", async () => {
    await make(DOCS);
    const bad = await make(REPO);
    fs.writeFileSync(
      path.join(storeRoot, "workspaces", ws, "history-bindings", `${bad.input.historyBindingId}.json`), "{broken");
    const r = await select({ scope: tree("docs/api/") });
    expect(r.status).toBe("unavailable");
  });

  it("rejects unknown request fields and a request with neither scope nor binding", async () => {
    await make(DOCS);
    await expect(select({ scope: DOCS, extra: 1 })).rejects.toThrow();
    await expect(select({})).rejects.toThrow();
  });

  it("returns none when the workspace has no bindings", async () => {
    expect(await select({ scope: DOCS })).toEqual({ status: "none" });
  });

  it("gives the same answer after a restart", async () => {
    const b = await make(DOCS);
    await make(REPO);
    const before = await select({ scope: tree("docs/x/") });
    const after = await select({ scope: tree("docs/x/") });
    expect(before).toEqual(after);
    expect(selectedId(after)).toBe(b.input.historyBindingId);
  });

  it("stays consistent under concurrent selection, pause and update", async () => {
    const b = await make(DOCS);
    await make(REPO);
    const { bindings } = open();
    const writers = Promise.all([
      bindings.pause(b.key),
      bindings.update(b.key, { watermark: { observedAt: iso(nowMs + 10), commit: "def456" },
        coverage: { basis: "git-history", continuity: "continuous" } }).catch(() => undefined),
    ]);
    const readers = await Promise.all(Array.from({ length: 20 }, () => select({ scope: tree("docs/x/") })));
    await writers;
    for (const r of readers) {
      expect(selectedId(r)).toBe(b.input.historyBindingId);
    }
    const final = await select({ scope: tree("docs/x/") });
    expect(final.status === "selected" && final.stale).toBe(true);
  });
});
