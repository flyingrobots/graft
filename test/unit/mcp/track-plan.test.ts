import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseOperationPlan, serializeOperationPlan } from "../../../src/contracts/operation-plan.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import { createHistoryBindingService } from "../../../src/mcp/history-binding.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { buildTrackPlan, scanWorkspaceFiles, type FileEntry, type TrackPlanInput } from "../../../src/mcp/track-plan.js";

const ws = generateTypedId("workspace");
const inc = generateTypedId("incarnation");
const scopeId = generateTypedId("trackingScope");
const hb = generateTypedId("historyBinding");

const entries: FileEntry[] = [
  { path: "docs/a.md", bytes: 100 },
  { path: "docs/sub/b.md", bytes: 50 },
  { path: "docs/big.bin", bytes: 10_000_000 },
  { path: "src/code.ts", bytes: 700 },
  { path: "node_modules/x/index.js", bytes: 900 },
  { path: "dist/out.js", bytes: 300 },
  { path: ".git/HEAD", bytes: 20 },
  { path: "docs/private/secret.md", bytes: 5 },
];

const input = (over: Partial<TrackPlanInput> = {}): TrackPlanInput => ({
  workspaceId: ws,
  incarnationId: inc,
  trackingScopeId: scopeId,
  historyBindingId: hb,
  scope: { root: ".", include: ["docs/**"], exclude: [] },
  entries,
  maintenanceMode: "session-bound",
  grantEpoch: 7,
  retentionDays: 30,
  storage: "graft-managed",
  graftignore: ["docs/private/**"],
  maxFileBytes: 1_000_000,
  createdAt: "2026-06-19T00:00:00.000Z",
  expiresAt: "2026-06-19T01:00:00.000Z",
  ...over,
});

function ok(over: Partial<TrackPlanInput> = {}) {
  const r = buildTrackPlan(input(over));
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
  return r.plan;
}

describe("buildTrackPlan disclosure", () => {
  it("estimates a docs-only scope and discloses ignored categories", () => {
    const plan = ok();
    expect(plan.operation).toBe("track");
    expect(plan.preconditions["estimate"]).toEqual({ files: 2, bytes: 150 });
    expect(plan.preconditions["ignored"]).toEqual({
      graftignore: { files: 1, bytes: 5 },
      large: { files: 1, bytes: 10_000_000 },
    });
    expect(plan.preconditions["scope"]).toEqual({ root: ".", include: ["docs/**"], exclude: [] });
    expect(plan.preconditions["maintenanceMode"]).toBe("session-bound");
    expect(plan.preconditions["retentionDays"]).toBe(30);
    expect(plan.preconditions["historyStorage"]).toBe("graft-managed");
    expect(plan.effects.targetRepoMutation).toBe(false);
    expect(plan.effects.writeTargets).toEqual([`workspaces/${ws}/history/${hb}/provider`]);
    expect(plan.effects.targets).toContain(`workspaces/${ws}/history/${hb}/provider`);
  });

  it("counts vcs, vendor and generated paths as ignored when the scope is the whole tree", () => {
    const plan = ok({ scope: { root: ".", include: [], exclude: [] }, graftignore: [], maxFileBytes: 1_000_000 });
    expect(plan.preconditions["ignored"]).toEqual({
      generated: { files: 1, bytes: 300 },
      large: { files: 1, bytes: 10_000_000 },
      vcs: { files: 1, bytes: 20 },
      vendor: { files: 1, bytes: 900 },
    });
    expect(plan.preconditions["estimate"]).toEqual({ files: 4, bytes: 855 });
  });

  it("anchors every ignore category at any depth", () => {
    const nested: FileEntry[] = [
      { path: "pkg/.git/HEAD", bytes: 1 },
      { path: "pkg/dist/x.js", bytes: 2 },
      { path: "pkg/node_modules/y.js", bytes: 4 },
      { path: "pkg/src/ok.ts", bytes: 8 },
      { path: "pkg/.github/ci.yml", bytes: 16 },
      { path: "pkg/distribution/z.ts", bytes: 32 },
    ];
    const plan = ok({ entries: nested, scope: { root: ".", include: [], exclude: [] }, graftignore: [] });
    expect(plan.preconditions["ignored"]).toEqual({
      generated: { files: 1, bytes: 2 },
      vcs: { files: 1, bytes: 1 },
      vendor: { files: 1, bytes: 4 },
    });
    expect(plan.preconditions["estimate"]).toEqual({ files: 3, bytes: 56 });
  });

  it("matches categories relative to the scope root", () => {
    const plan = ok({
      entries: [{ path: "docs/dist/a.md", bytes: 3 }, { path: "docs/keep.md", bytes: 5 }, { path: "dist/o.js", bytes: 7 }],
      scope: { root: "docs", include: [], exclude: [] }, graftignore: [],
    });
    expect(plan.preconditions["ignored"]).toEqual({ generated: { files: 1, bytes: 3 } });
    expect(plan.preconditions["estimate"]).toEqual({ files: 1, bytes: 5 });
  });

  it("applies the scope root and exclude globs", () => {
    const plan = ok({ scope: { root: "docs", include: [], exclude: ["sub/**"] }, graftignore: [] });
    expect(plan.preconditions["estimate"]).toEqual({ files: 2, bytes: 105 });
  });

  it("supports durable-grant maintenance with a grant id", () => {
    const plan = ok({ maintenanceMode: "durable-grant", grantId: "grant_docs" });
    expect(plan.preconditions["maintenanceMode"]).toBe("durable-grant");
    expect(plan.preconditions["grantId"]).toBe("grant_docs");
  });
});

describe("buildTrackPlan identity", () => {
  it("is invariant under entry order and changes with each disclosed field", () => {
    const base = ok().planDigest;
    expect(ok({ entries: [...entries].reverse() }).planDigest).toBe(base);
    expect(ok({ retentionDays: 31 }).planDigest).not.toBe(base);
    expect(ok({ maintenanceMode: "durable-grant", grantId: "grant_docs" }).planDigest).not.toBe(base);
    expect(ok({ scope: { root: ".", include: ["docs/a.md"], exclude: [] } }).planDigest).not.toBe(base);
    expect(ok({ entries: [...entries, { path: "docs/c.md", bytes: 1 }] }).planDigest).not.toBe(base);
    expect(ok({ grantEpoch: 8 }).planDigest).not.toBe(base);
    expect(ok({ maxFileBytes: 60 }).planDigest).not.toBe(base);
    expect(ok({ graftignore: ["docs/sub/**"] }).planDigest).not.toBe(base);
    expect(ok({ graftignore: [] }).planDigest).not.toBe(base);
  });

  it("yields one digest across concurrent builds", async () => {
    const digests = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        Promise.resolve().then(() => ok({ entries: i % 2 === 0 ? entries : [...entries].reverse() }).planDigest)),
    );
    expect(new Set(digests).size).toBe(1);
  });
});

describe("buildTrackPlan denials", () => {
  const reason = (over: Partial<TrackPlanInput>) => {
    const r = buildTrackPlan(input(over));
    return r.ok ? "ok" : r.reason;
  };

  it("refuses repo-local storage", () => {
    expect(reason({ storage: "repo-local" as never })).toBe("REPO_LOCAL_UNSUPPORTED");
  });
  it("refuses an absolute or escaping scope", () => {
    expect(reason({ scope: { root: "/etc", include: [], exclude: [] } })).toBe("INVALID_SCOPE");
    expect(reason({ scope: { root: "../x", include: [], exclude: [] } })).toBe("INVALID_SCOPE");
    expect(reason({ scope: { root: ".", include: ["../x/**"], exclude: [] } })).toBe("INVALID_SCOPE");
  });
  it("refuses malformed ids", () => {
    expect(reason({ workspaceId: "ws_nope" })).toBe("INVALID_ID");
    expect(reason({ historyBindingId: ws })).toBe("INVALID_ID");
  });
  it("refuses a maintenance mode and grant mismatch", () => {
    expect(reason({ maintenanceMode: "durable-grant" })).toBe("INVALID_MAINTENANCE");
    expect(reason({ maintenanceMode: "session-bound", grantId: "grant_docs" })).toBe("INVALID_MAINTENANCE");
    expect(reason({ maintenanceMode: "forever" as never })).toBe("INVALID_MAINTENANCE");
  });
  it("refuses a bad retention", () => {
    expect(reason({ retentionDays: -1 })).toBe("INVALID_RETENTION");
    expect(reason({ retentionDays: 1.5 })).toBe("INVALID_RETENTION");
  });
  it("refuses an incomplete or empty estimate", () => {
    expect(reason({ truncated: true })).toBe("ESTIMATE_INCOMPLETE");
    expect(reason({ entries: [] })).toBe("NOTHING_TO_TRACK");
    expect(reason({ scope: { root: ".", include: ["nothing/**"], exclude: [] } })).toBe("NOTHING_TO_TRACK");
  });
  it("accepts the numeric boundaries", () => {
    const edge = [{ path: "docs/a.md", bytes: 0 }, { path: "docs/b.md", bytes: 5 }, { path: "docs/c.md", bytes: 6 }];
    const plan = ok({ entries: edge, grantEpoch: 0, maxFileBytes: 5, graftignore: [] });
    expect(plan.preconditions["grantEpoch"]).toBe(0);
    expect(plan.preconditions["estimate"]).toEqual({ files: 2, bytes: 5 });
    expect(plan.preconditions["ignored"]).toEqual({ large: { files: 1, bytes: 6 } });
    expect(ok({ entries: [{ path: "docs/a.md", bytes: 0 }], maxFileBytes: 0, graftignore: [] }).preconditions["estimate"])
      .toEqual({ files: 1, bytes: 0 });
  });
  it("discloses the graftignore patterns even when they match nothing", () => {
    expect(ok({ graftignore: ["zzz/**"] }).preconditions["graftignore"]).toEqual(["zzz/**"]);
    expect(ok({ graftignore: ["zzz/**"] }).planDigest).not.toBe(ok({ graftignore: ["yyy/**"] }).planDigest);
  });
  it("refuses non-canonical entry paths", () => {
    for (const p of ["./docs/a.md", "docs//a.md", "docs/./a.md", "docs/a.md/", "docs\\a.md", ""]) {
      expect(reason({ entries: [{ path: p, bytes: 1 }, ...entries] }), p).toBe("MALFORMED_INPUT");
    }
  });
  it("refuses bad numeric fields and entry sizes", () => {
    expect(buildTrackPlan(input({ grantEpoch: -1 }))).toMatchObject({ ok: false, reason: "MALFORMED_INPUT", detail: "grantEpoch" });
    expect(buildTrackPlan(input({ maxFileBytes: 1.5 }))).toMatchObject({ ok: false, reason: "MALFORMED_INPUT", detail: "maxFileBytes" });
    expect(reason({ entries: [{ path: "docs/a.md", bytes: -1 }] })).toBe("MALFORMED_INPUT");
    expect(reason({ entries: [{ path: "docs/a.md", bytes: 1 }, { path: "docs/a.md", bytes: 1 }] })).toBe("MALFORMED_INPUT");
    expect(buildTrackPlan(input({ graftignore: ["../x"] }))).toMatchObject({ ok: false, reason: "INVALID_SCOPE", detail: "graftignore" });
  });
  it("refuses a non-object input", () => {
    expect(buildTrackPlan(null as never)).toMatchObject({ ok: false, reason: "MALFORMED_INPUT" });
  });
  it("surfaces plan time errors", () => {
    expect(reason({ expiresAt: "2026-06-18T00:00:00.000Z" })).toBe("BAD_EXPIRY");
  });
});

describe("scanWorkspaceFiles", () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-tp-")));
    fs.mkdirSync(path.join(root, "docs/sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs/a.md"), "hello");
    fs.writeFileSync(path.join(root, "docs/sub/b.md"), "hi");
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it("lists regular files with sizes, sorted, using forward slashes", () => {
    const r = scanWorkspaceFiles(root);
    expect(r.truncated).toBe(false);
    expect(r.entries).toEqual([{ path: "docs/a.md", bytes: 5 }, { path: "docs/sub/b.md", bytes: 2 }]);
  });

  it("does not follow symlinks", () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-tp-out-")));
    try {
      fs.writeFileSync(path.join(outside, "leak.md"), "secret");
      fs.symlinkSync(outside, path.join(root, "docs/link"));
      fs.symlinkSync(path.join(outside, "leak.md"), path.join(root, "docs/leak.md"));
      expect(scanWorkspaceFiles(root).entries.map((e) => e.path)).toEqual(["docs/a.md", "docs/sub/b.md"]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reports truncation at the entry limit", () => {
    const r = scanWorkspaceFiles(root, { maxEntries: 1 });
    expect(r.truncated).toBe(true);
    expect(r.entries.length).toBe(1);
  });

  it("does not count .git or node_modules entries toward the entry limit", () => {
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, "node_modules/p"), { recursive: true });
    for (const f of [".git/a", ".git/b", "node_modules/p/i.js", "node_modules/j.js"]) fs.writeFileSync(path.join(root, f), "x");
    const r = scanWorkspaceFiles(root, { maxEntries: 2 });
    expect(r.truncated).toBe(false);
    expect(r.entries.map((e) => e.path)).toEqual([".git/a", ".git/b", "docs/a.md", "docs/sub/b.md", "node_modules/j.js", "node_modules/p/i.js"]);
    expect(scanWorkspaceFiles(root, { maxEntries: 1 }).truncated).toBe(true);
  });

  it("allows files exactly at the depth limit", () => {
    expect(scanWorkspaceFiles(root, { maxDepth: 2 }).truncated).toBe(false);
  });

  it("reports truncation at the depth limit", () => {
    expect(scanWorkspaceFiles(root, { maxDepth: 1 }).truncated).toBe(true);
  });

  it("feeds a plan without a truncation refusal", () => {
    const scan = scanWorkspaceFiles(root);
    const r = buildTrackPlan(input({ entries: scan.entries, truncated: scan.truncated, graftignore: [], maxFileBytes: 1000 }));
    expect(r.ok).toBe(true);
  });
});

describe("track plan with the history binding", () => {
  let root: string;
  beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-tp-store-"))); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it("survives serialization, writes nothing, and drives an activation that reopens", async () => {
    const storeRoot = path.join(root, "home");
    const plan = ok();
    expect(fs.existsSync(storeRoot)).toBe(false);

    const parsed = parseOperationPlan(serializeOperationPlan(plan));
    expect(parsed.ok && parsed.plan.planDigest).toBe(plan.planDigest);

    const service = createHistoryBindingService(createRecordRepositories(createRecordStore({ root: storeRoot })));
    const scope = plan.preconditions["scope"] as { root: string; include: string[]; exclude: string[] };
    await service.activate({
      historyBindingId: hb, historyStoreId: generateTypedId("historyStore"), workspaceId: ws, incarnationId: inc,
      trackingScopeId: scopeId, scope, storage: "graft-managed",
      provider: { kind: "echo-native", adapter: "echo" },
      watermark: { observedAt: "2026-06-19T00:00:00.000Z" },
      coverage: { basis: "git-history", continuity: "unknown" },
      trackingAuthorizationRef: "ta_docs", consentAuthorityRecordId: generateTypedId("consentAuthority"),
    });

    const reopened = createHistoryBindingService(createRecordRepositories(createRecordStore({ root: storeRoot })));
    const q = await reopened.query({ workspaceId: ws, historyBindingId: hb });
    expect(q.status).toBe("readable");
    if (q.status === "readable") expect(q.binding.scope).toEqual(scope);
  });
});
