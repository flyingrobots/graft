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
