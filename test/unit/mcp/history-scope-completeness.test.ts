import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService, type HistoryBindingInput } from "../../../src/mcp/history-binding.js";
import { createBindingSelector } from "../../../src/mcp/history-binding-selection.js";
import { assessScope, createSelectionAssessor } from "../../../src/mcp/history-scope-completeness.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";

const tree = (root: string, ...include: string[]) => ({
  root, include: include.length > 0 ? include : ["**/*"], exclude: [] as string[],
});
const REPO = tree("");
const DOCS = tree("docs/");
const GUIDES = tree("docs/guides/");
const SRC = tree("src/");
const GLOBBY = { root: "", include: ["**/*.md"], exclude: [] as string[] };

describe("assessScope (restrictable claims)", () => {
  const assess = (tracked: unknown, requested: unknown) =>
    assessScope({ tracked, requested, claim: "restrictable" });

  it("is complete when the tracked scope equals or contains the request", () => {
    expect(assess(DOCS, DOCS)).toEqual({ scopeCompleteness: "complete" });
    expect(assess(REPO, GUIDES)).toEqual({ scopeCompleteness: "complete" });
  });

  it("is partial when the request exceeds or overlaps the tracked scope", () => {
    expect(assess(DOCS, REPO)).toEqual({ scopeCompleteness: "partial" });
    expect(assess(tree("", "docs/**", "src/**"), tree("", "src/**", "test/**"))).toEqual({ scopeCompleteness: "partial" });
  });

  it("is insufficient for a disjoint scope and for an unprovable relation", () => {
    expect(assess(DOCS, SRC)).toEqual({ scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE" });
    expect(assess(GLOBBY, DOCS)).toEqual({ scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE" });
  });

  it("is insufficient for an invalid scope rather than throwing a guess", () => {
    expect(assess(DOCS, { root: "/etc/" })).toEqual({ scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE" });
    expect(assess("nope", DOCS)).toEqual({ scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE" });
  });

  it("refuses unknown request fields", () => {
    expect(() => assessScope({ tracked: DOCS, requested: DOCS, claim: "restrictable", extra: 1 } as never)).toThrow(/Unknown/);
    expect(() => assessScope({ tracked: DOCS, requested: DOCS, claim: "bogus" } as never)).toThrow(/claim/);
  });
});

describe("assessScope (whole-workspace claims)", () => {
  const assess = (tracked: unknown, requested: unknown) =>
    assessScope({ tracked, requested, claim: "whole-workspace" });

  it("is complete only when tracked and requested both cover the workspace", () => {
    expect(assess(REPO, REPO)).toEqual({ scopeCompleteness: "complete" });
  });

  it("never lets a docs-only query produce a repository-wide claim", () => {
    const insufficient = { scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE" };
    expect(assess(DOCS, DOCS)).toEqual(insufficient);
    expect(assess(REPO, DOCS)).toEqual(insufficient);
    expect(assess(DOCS, REPO)).toEqual(insufficient);
    expect(assess(GLOBBY, GLOBBY)).toEqual(insufficient);
  });
});

describe("selection assessor", () => {
  let root: string;
  let storeRoot: string;
  const ws = generateTypedId("workspace");
  const nowMs = Date.parse("2026-06-19T00:00:00.000Z");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-hsc-")));
    storeRoot = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = () => {
    const repos = createRecordRepositories(createRecordStore({ root: storeRoot }));
    const bindings = createHistoryBindingService(repos, () => new Date(nowMs));
    const assessor = createSelectionAssessor(createBindingSelector(repos, bindings));
    return { bindings, assessor };
  };

  const make = async (scope: HistoryBindingInput["scope"]) => {
    const input: HistoryBindingInput = {
      historyBindingId: generateTypedId("historyBinding"),
      historyStoreId: generateTypedId("historyStore"),
      workspaceId: ws,
      incarnationId: generateTypedId("incarnation"),
      trackingScopeId: generateTypedId("trackingScope"),
      scope,
      storage: "graft-managed",
      provider: { kind: "echo-native", adapter: "echo" },
      watermark: { observedAt: new Date(nowMs).toISOString(), commit: "abc123" },
      coverage: { basis: "git-history", continuity: "continuous" },
      trackingAuthorizationRef: "ta_456",
      consentAuthorityRecordId: generateTypedId("consentAuthority"),
    };
    await open().bindings.activate(input);
    return { input, key: { workspaceId: ws, historyBindingId: input.historyBindingId } };
  };

  const run = (scope: unknown, claim: "restrictable" | "whole-workspace" = "restrictable") =>
    open().assessor.assess({ workspaceId: ws, scope, claim });

  it("reports complete for a covering binding and partial for a narrower one", async () => {
    await make(DOCS);
    const covered = await run(GUIDES);
    expect(covered).toMatchObject({ status: "assessed", scopeCompleteness: "complete", stale: false });
    // no binding contains the repo-wide request, so selection finds none
    expect(await run(REPO)).toEqual({ status: "none" });
  });

  it("denies a repository-wide dead-symbol claim from a docs-only binding", async () => {
    await make(DOCS);
    expect(await run(DOCS, "whole-workspace")).toMatchObject({
      status: "assessed", scopeCompleteness: "insufficient", code: "INSUFFICIENT_SCOPE",
    });
    expect(await run(REPO, "whole-workspace")).toEqual({ status: "none" });
  });

  it("answers a whole-workspace claim from a repository-wide binding", async () => {
    await make(REPO);
    expect(await run(REPO, "whole-workspace")).toMatchObject({ status: "assessed", scopeCompleteness: "complete" });
    expect(await run(DOCS, "whole-workspace")).toMatchObject({ scopeCompleteness: "insufficient" });
  });

  it("keeps a paused binding readable but visibly stale", async () => {
    const b = await make(DOCS);
    await open().bindings.pause(b.key);
    expect(await run(GUIDES)).toMatchObject({ status: "assessed", scopeCompleteness: "complete", stale: true });
  });

  it("never merges ambiguous overlapping bindings", async () => {
    await make(tree("", "docs/**", "src/**"));
    await make(tree("", "docs/**", "test/**"));
    const r = await run(DOCS);
    expect(r.status).toBe("ambiguous");
    expect(r).not.toHaveProperty("scopeCompleteness");
  });

  it("reports partial when an explicit binding is narrower than the request", async () => {
    const b = await make(DOCS);
    const r = await open().assessor.assess({
      workspaceId: ws, historyBindingId: b.input.historyBindingId, scope: REPO, claim: "restrictable",
    });
    expect(r).toMatchObject({ status: "assessed", rule: "explicit", scopeCompleteness: "partial" });
  });

  it("returns only the protected output fields", async () => {
    await make(DOCS);
    const r = await run(GUIDES);
    expect(Object.keys(r).sort()).toEqual(["coverage", "rule", "scopeCompleteness", "stale", "status", "temporalCompleteness"].sort());
    const denied = await run(DOCS, "whole-workspace");
    expect(Object.keys(denied).sort()).toEqual(["code", "coverage", "rule", "scopeCompleteness", "stale", "status", "temporalCompleteness"].sort());
  });

  it("refuses unknown assess fields", async () => {
    await expect(open().assessor.assess({ workspaceId: ws, scope: DOCS, claim: "restrictable", x: 1 } as never)).rejects.toThrow(/Unknown/);
  });

  it("survives restart and stays stable under concurrent assess and pause", async () => {
    const b = await make(DOCS);
    const before = await run(GUIDES);
    const writers = Promise.all([open().bindings.pause(b.key), open().bindings.pause(b.key)]);
    const readers = await Promise.all(Array.from({ length: 20 }, () => run(GUIDES)));
    await writers;
    for (const r of readers) {
      expect(r).toMatchObject({ status: "assessed", scopeCompleteness: "complete" });
    }
    const after = await run(GUIDES);
    expect(before).toMatchObject({ stale: false });
    expect(after).toMatchObject({ scopeCompleteness: "complete", stale: true });
  });
});
