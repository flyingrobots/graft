import { describe, expect, it } from "vitest";
import { ResourceCapabilityStore } from "../../../src/daemon/resource-capabilities.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { parseOperationPlan, serializeOperationPlan, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import {
  authorizeRepoLocalTrackPlan,
  buildRepoLocalTrackPlan,
  buildTrackPlan,
  type FileEntry,
  type RepoLocalTrackPlanInput,
} from "../../../src/mcp/track-plan.js";

const ws = generateTypedId("workspace");
const inc = generateTypedId("incarnation");
const scopeId = generateTypedId("trackingScope");
const hb = generateTypedId("historyBinding");

const entries: FileEntry[] = [
  { path: "docs/a.md", bytes: 100 },
  { path: "src/code.ts", bytes: 700 },
  { path: "node_modules/x/index.js", bytes: 900 },
];

const input = (over: Record<string, unknown> = {}): RepoLocalTrackPlanInput => ({
  workspaceId: ws,
  incarnationId: inc,
  trackingScopeId: scopeId,
  historyBindingId: hb,
  scope: { root: ".", include: ["**"], exclude: [] },
  entries,
  maintenanceMode: "session-bound",
  grantEpoch: 3,
  retentionDays: 30,
  storage: "repo-local",
  consent: { scope: "repo-local-history", targetWriteAcknowledged: true },
  maxFileBytes: 1_000_000,
  createdAt: "2026-06-19T00:00:00.000Z",
  expiresAt: "2026-06-19T01:00:00.000Z",
  ...over,
}) as RepoLocalTrackPlanInput;

function plan(over: Record<string, unknown> = {}): OperationPlan {
  const r = buildRepoLocalTrackPlan(input(over));
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
  return r.plan;
}
const reason = (over: Record<string, unknown>): string => {
  const r = buildRepoLocalTrackPlan(input(over));
  return r.ok ? "ok" : r.reason;
};

describe("buildRepoLocalTrackPlan disclosure", () => {
  it("discloses exact target writes, full-worktree authority and the stronger approval scope", () => {
    const p = plan();
    expect(p.operation).toBe("track");
    expect(p.effects.targetRepoMutation).toBe(true);
    expect(p.effects.writeTargets).toEqual([
      ".graft/history/" + hb + "/provider",
      ".graft/manifest.json",
      `workspaces/${ws}/history/${hb}/binding`,
    ].sort());
    for (const t of p.effects.writeTargets) {
      expect(p.effects.targets).toContain(t);
      expect(t).not.toMatch(/[*?]|^\/|\.\.|\/$/u);
    }
    expect(p.preconditions["historyStorage"]).toBe("repo-local");
    expect(p.preconditions["scopeAuthority"]).toBe("full-worktree");
    expect(p.preconditions["requiredCapability"]).toBe("workspace-mutate-target");
    expect(p.preconditions["consentScope"]).toBe("repo-local-history");
    expect(p.preconditions["estimate"]).toEqual({ files: 2, bytes: 800 });
    expect(p.approval).toEqual({ scope: "enable_repo_local_history", audience: "graft-daemon" });
  });

  it("gives a different digest than the managed plan for the same inputs", () => {
    const managed = buildTrackPlan({ ...input(), storage: "graft-managed" } as never);
    expect(managed.ok).toBe(true);
    if (managed.ok) expect(managed.plan.planDigest).not.toBe(plan().planDigest);
    if (managed.ok) expect(managed.plan.approval["scope"]).toBe("enable_structural_history");
  });

  it("survives serialize/parse (restart) unchanged", () => {
    const p = plan();
    const back = parseOperationPlan(serializeOperationPlan(p));
    expect(back.ok).toBe(true);
    if (back.ok) expect(back.plan).toEqual(p);
  });

  it("yields one digest across concurrent builds", async () => {
    const digests = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        Promise.resolve().then(() => plan({ entries: i % 2 === 0 ? entries : [...entries].reverse() }).planDigest)),
    );
    expect(new Set(digests).size).toBe(1);
  });
});

describe("buildRepoLocalTrackPlan denials", () => {
  it("refuses a partial or unprovable scope", () => {
    expect(reason({ scope: { root: ".", include: ["docs/**"], exclude: [] } })).toBe("PARTIAL_SCOPE");
    expect(reason({ scope: { root: "docs", include: ["**"], exclude: [] } })).toBe("PARTIAL_SCOPE");
    expect(reason({ scope: { root: ".", include: ["**"], exclude: ["src/**"] } })).toBe("PARTIAL_SCOPE");
    expect(reason({ scope: { root: ".", include: ["{a,b}/**"], exclude: [] } })).toBe("PARTIAL_SCOPE");
  });
  it("refuses a malformed scope", () => {
    expect(reason({ scope: { root: "/etc", include: ["**"], exclude: [] } })).toBe("INVALID_SCOPE");
    expect(reason({ scope: "all" })).toBe("INVALID_SCOPE");
  });
  it("refuses the managed storage target through the repo-local entry point", () => {
    expect(reason({ storage: "graft-managed" })).toBe("STORAGE_MISMATCH");
    expect(reason({ storage: undefined })).toBe("STORAGE_MISMATCH");
  });
  it("refuses missing, unknown, inherited or mistyped consent", () => {
    const bad: unknown[] = [
      undefined,
      null,
      "yes",
      [],
      {},
      { scope: "repo-local-history" },
      { scope: "repo-local-history", targetWriteAcknowledged: false },
      { scope: "repo-local-history", targetWriteAcknowledged: "true" },
      { scope: "enable_structural_history", targetWriteAcknowledged: true },
      { scope: "repo-local-history", targetWriteAcknowledged: true, extra: 1 },
      Object.create({ scope: "repo-local-history", targetWriteAcknowledged: true }) as unknown,
      Object.assign(Object.create({ targetWriteAcknowledged: true }) as object, { scope: "repo-local-history" }),
    ];
    for (const consent of bad) expect(reason({ consent }), JSON.stringify(consent)).toBe("INVALID_CONSENT");
  });
  it("refuses non-string and malformed ids", () => {
    for (const key of ["workspaceId", "incarnationId", "trackingScopeId", "historyBindingId"]) {
      expect(reason({ [key]: 7 }), key).toBe("INVALID_ID");
      expect(reason({ [key]: { toString: () => ws } }), key).toBe("INVALID_ID");
    }
    expect(reason({ historyBindingId: ws })).toBe("INVALID_ID");
  });
  it("still applies the managed builder's input checks", () => {
    expect(reason({ truncated: true })).toBe("ESTIMATE_INCOMPLETE");
    expect(reason({ entries: [] })).toBe("NOTHING_TO_TRACK");
    expect(reason({ retentionDays: -1 })).toBe("INVALID_RETENTION");
    expect(reason({ maintenanceMode: "durable-grant" })).toBe("INVALID_MAINTENANCE");
    expect(buildRepoLocalTrackPlan(null as never)).toMatchObject({ ok: false, reason: "MALFORMED_INPUT" });
  });
  it("keeps buildTrackPlan refusing repo-local storage", () => {
    expect(buildTrackPlan(input() as never)).toMatchObject({ ok: false, reason: "REPO_LOCAL_UNSUPPORTED" });
  });
});

describe("authorizeRepoLocalTrackPlan", () => {
  function setup() {
    let now = 1_000_000;
    const sessions = new SessionGrantRegistry({ nowMs: () => now });
    const store = new ResourceCapabilityStore(sessions);
    const issued = sessions.issue({ roots: ["/work"], ttlMs: 10_000 });
    return { sessions, store, issued, advance: (ms: number) => { now += ms; } };
  }
  const mutate = (id: string) => ({ capability: "workspace-mutate-target", resource: { kind: "workspace", ids: [id] }, actions: ["mutate"] });

  it("allows a live grant holding workspace-mutate-target for the plan's workspace", () => {
    const { store, issued } = setup();
    store.attach(issued.grantId, mutate(ws));
    expect(authorizeRepoLocalTrackPlan(store, issued.credential, plan())).toEqual({ ok: true, grantId: issued.grantId });
  });
  it("refuses other capabilities, other workspaces and no capability", () => {
    const { store, issued } = setup();
    expect(authorizeRepoLocalTrackPlan(store, issued.credential, plan())).toEqual({ ok: false, reason: "not-granted" });
    store.attach(issued.grantId, mutate(generateTypedId("workspace")));
    store.attach(issued.grantId, { capability: "workspace-manage-history", resource: { kind: "workspace", ids: [ws] }, actions: ["pause", "resume", "purge", "relink", "forget"] });
    store.attach(issued.grantId, { capability: "workspace-read", resource: { kind: "workspace", ids: [ws] }, actions: ["status", "explain"] });
    expect(authorizeRepoLocalTrackPlan(store, issued.credential, plan())).toEqual({ ok: false, reason: "not-granted" });
  });
  it("refuses an unknown credential, an expired grant and a revoked grant", () => {
    const { store, sessions, issued, advance } = setup();
    store.attach(issued.grantId, mutate(ws));
    expect(authorizeRepoLocalTrackPlan(store, "nope", plan())).toEqual({ ok: false, reason: "unknown" });
    sessions.revoke(issued.grantId);
    expect(authorizeRepoLocalTrackPlan(store, issued.credential, plan())).toEqual({ ok: false, reason: "revoked" });
    const second = setup();
    second.store.attach(second.issued.grantId, mutate(ws));
    second.advance(10_001);
    expect(authorizeRepoLocalTrackPlan(second.store, second.issued.credential, plan())).toEqual({ ok: false, reason: "expired" });
    void advance;
  });
  it("refuses a plan that is not a repo-local track plan, before asking the store", () => {
    const { store, issued } = setup();
    store.attach(issued.grantId, mutate(ws));
    const managed = buildTrackPlan({ ...input(), storage: "graft-managed", consent: undefined } as never);
    if (!managed.ok) throw new Error("managed plan");
    expect(authorizeRepoLocalTrackPlan(store, issued.credential, managed.plan)).toEqual({ ok: false, reason: "not-repo-local" });
    expect(authorizeRepoLocalTrackPlan(store, issued.credential, { ...plan(), operation: "forget" } as never)).toEqual({ ok: false, reason: "not-repo-local" });
    expect(authorizeRepoLocalTrackPlan(store, issued.credential, null as never)).toEqual({ ok: false, reason: "not-repo-local" });
  });
  it("sees revocation between plan and commit, and concurrent checks agree", async () => {
    const { store, sessions, issued } = setup();
    store.attach(issued.grantId, mutate(ws));
    const p = plan();
    const before = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => authorizeRepoLocalTrackPlan(store, issued.credential, p))));
    expect(before.every((d) => d.ok)).toBe(true);
    sessions.revoke(issued.grantId);
    const after = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => authorizeRepoLocalTrackPlan(store, issued.credential, p))));
    expect(after.every((d) => !d.ok)).toBe(true);
  });
});
