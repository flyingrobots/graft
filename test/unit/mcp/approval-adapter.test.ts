import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOperationPlan, type OperationPlan } from "../../../src/contracts/operation-plan.js";
import {
  createApprovalAdapter,
  issueApprovalToken,
  type ApprovalClaimsInput,
} from "../../../src/mcp/approval-adapter.js";
import { createRecordStore, type RecordStore } from "../../../src/mcp/record-store.js";

const NOW = new Date("2026-06-19T00:30:00.000Z");
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const AUDIENCE = "graft-daemon";

function plan(over: { operation?: string; workspaceId?: string; incarnationId?: string; scope?: string; audience?: string; targets?: string[]; expiresAt?: string } = {}): OperationPlan {
  const targets = over.targets ?? ["hb_a/provider"];
  const r = buildOperationPlan({
    operation: over.operation ?? "track",
    workspaceId: over.workspaceId ?? "ws_abc",
    incarnationId: over.incarnationId ?? "wi_cur",
    createdAt: "2026-06-19T00:00:00.000Z",
    expiresAt: over.expiresAt ?? "2026-06-19T01:00:00.000Z",
    preconditions: { grantEpoch: 7 },
    effects: { targets, writeTargets: targets, targetRepoMutation: false, retainedArtifacts: [] },
    residualRecords: [],
    approval: { scope: over.scope ?? "enable_structural_history", audience: over.audience ?? AUDIENCE },
  });
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

const claimsFor = (p: OperationPlan, over: Partial<ApprovalClaimsInput> = {}): ApprovalClaimsInput => ({
  planDigest: p.planDigest,
  operation: p.operation,
  workspaceId: p.workspaceId,
  incarnationId: p.incarnationId,
  scope: "enable_structural_history",
  audience: AUDIENCE,
  issuedAt: "2026-06-19T00:10:00.000Z",
  expiresAt: "2026-06-19T00:50:00.000Z",
  ...over,
});

describe("approval adapter", () => {
  let root: string;
  let store: RecordStore;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-aa-")));
    store = createRecordStore({ root: path.join(root, "home") });
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const adapterOver = (s: RecordStore, over: { key?: Buffer; now?: Date } = {}) =>
    createApprovalAdapter({ store: s, key: over.key ?? KEY, audience: AUDIENCE, now: () => over.now ?? NOW });
  const issue = (p: OperationPlan, over: Partial<ApprovalClaimsInput> = {}, key: Buffer = KEY) =>
    issueApprovalToken(key, claimsFor(p, over));

  it("approves a plan once with a valid host token", async () => {
    const p = plan();
    const r = await adapterOver(store).approve(p, issue(p));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.approvalId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("refuses a second presentation of the same token", async () => {
    const p = plan();
    const token = issue(p);
    const adapter = adapterOver(store);
    expect((await adapter.approve(p, token)).ok).toBe(true);
    expect(await adapter.approve(p, token)).toEqual({ ok: false, reason: "APPROVAL_REPLAYED" });
  });

  it("refuses a replay after a restart over the same store", async () => {
    const p = plan();
    const token = issue(p);
    expect((await adapterOver(store).approve(p, token)).ok).toBe(true);
    const restarted = adapterOver(createRecordStore({ root: path.join(root, "home") }));
    expect(await restarted.approve(p, token)).toEqual({ ok: false, reason: "APPROVAL_REPLAYED" });
  });

  it("lets exactly one of many concurrent presentations win", async () => {
    const p = plan();
    const token = issue(p);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => adapterOver(createRecordStore({ root: path.join(root, "home") })).approve(p, token)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const losers = results.filter((r) => !r.ok);
    expect(losers).toHaveLength(7);
    for (const l of losers) expect(l).toEqual({ ok: false, reason: "APPROVAL_REPLAYED" });
  });

  it("issues distinct tokens for the same claims", () => {
    const p = plan();
    expect(issue(p)).not.toBe(issue(p));
  });

  describe("binding", () => {
    const cases: { name: string; claims: (p: OperationPlan) => Partial<ApprovalClaimsInput>; field: string }[] = [
      { name: "another plan digest", claims: () => ({ planDigest: "sha256:" + "0".repeat(64) }), field: "planDigest" },
      { name: "another operation", claims: () => ({ operation: "forget" }), field: "operation" },
      { name: "another workspace", claims: () => ({ workspaceId: "ws_other" }), field: "workspaceId" },
      { name: "another incarnation", claims: () => ({ incarnationId: "wi_old" }), field: "incarnationId" },
      { name: "another scope", claims: () => ({ scope: "purge_history" }), field: "scope" },
      { name: "another audience", claims: () => ({ audience: "other-host" }), field: "audience" },
    ];
    for (const c of cases) {
      it(`refuses a token for ${c.name} and does not consume it`, async () => {
        const p = plan();
        const adapter = adapterOver(store);
        const bad = issue(p, c.claims(p));
        const r = await adapter.approve(p, bad);
        expect(r).toEqual({ ok: false, reason: "APPROVAL_MISMATCH", fields: [c.field] });
        // Nothing was consumed: a token with the same id would still be fresh, so a good one works.
        expect((await adapter.approve(p, issue(p))).ok).toBe(true);
        expect(fs.existsSync(path.join(root, "home", "approvals"))).toBe(true);
        expect(fs.readdirSync(path.join(root, "home", "approvals")).filter((n) => n.endsWith(".json"))).toHaveLength(1);
      });
    }

    it("refuses a token minted for a plan with a different resource set", async () => {
      const reviewed = plan({ targets: ["hb_a/provider"] });
      const widened = plan({ targets: ["hb_a/provider", "hb_b/provider"] });
      const token = issue(reviewed);
      const r = await adapterOver(store).approve(widened, token);
      expect(r).toEqual({ ok: false, reason: "APPROVAL_MISMATCH", fields: ["planDigest"] });
    });

    it("refuses when the plan names another audience than the adapter", async () => {
      const p = plan({ audience: "other-host" });
      const r = await adapterOver(store).approve(p, issue(p));
      expect(r).toEqual({ ok: false, reason: "APPROVAL_MISMATCH", fields: ["audience"] });
    });

    it("refuses when plan and token agree but name another audience than this adapter", async () => {
      const p = plan({ audience: "other-host" });
      const elsewhere = createApprovalAdapter({ store, key: KEY, audience: "graft-daemon-2", now: () => NOW });
      const r = await elsewhere.approve(p, issue(p, { audience: "other-host" }));
      expect(r).toEqual({ ok: false, reason: "APPROVAL_MISMATCH", fields: ["audience"] });
    });

    it("reports every mismatching field, sorted", async () => {
      const p = plan();
      const r = await adapterOver(store).approve(p, issue(p, { workspaceId: "ws_x", operation: "forget" }));
      expect(r).toEqual({ ok: false, reason: "APPROVAL_MISMATCH", fields: ["operation", "workspaceId"] });
    });
  });

  describe("time", () => {
    it("refuses an expired token", async () => {
      const p = plan();
      const r = await adapterOver(store, { now: new Date("2026-06-19T00:50:00.000Z") }).approve(p, issue(p));
      expect(r).toEqual({ ok: false, reason: "APPROVAL_EXPIRED" });
    });

    it("refuses a token issued in the future", async () => {
      const p = plan();
      const r = await adapterOver(store).approve(p, issue(p, { issuedAt: "2026-06-19T00:40:00.000Z" }));
      expect(r).toEqual({ ok: false, reason: "APPROVAL_EXPIRED" });
    });

    it("refuses an expired plan even with a live token", async () => {
      const p = plan({ expiresAt: "2026-06-19T00:20:00.000Z" });
      const r = await adapterOver(store).approve(p, issue(p));
      expect(r).toEqual({ ok: false, reason: "OPERATION_PLAN_STALE" });
    });
  });

  describe("forgery", () => {
    it("refuses a token signed with another key", async () => {
      const p = plan();
      const r = await adapterOver(store).approve(p, issue(p, {}, OTHER_KEY));
      expect(r).toEqual({ ok: false, reason: "APPROVAL_SIGNATURE_INVALID" });
    });

    it("refuses tampered claims under the original signature", async () => {
      const p = plan();
      const [prefix, , sig] = issue(p).split(".") as [string, string, string];
      const forged = Buffer.from(JSON.stringify({ ...claimsFor(p), v: 1, tokenId: "a".repeat(32), workspaceId: "ws_evil" })).toString("base64url");
      const r = await adapterOver(store).approve(p, `${prefix}.${forged}.${sig}`);
      expect(r).toEqual({ ok: false, reason: "APPROVAL_SIGNATURE_INVALID" });
    });

    it("refuses a truncated signature", async () => {
      const p = plan();
      const token = issue(p);
      const r = await adapterOver(store).approve(p, token.slice(0, -4));
      expect(r).toEqual({ ok: false, reason: "APPROVAL_SIGNATURE_INVALID" });
    });

    it("refuses malformed tokens", async () => {
      const p = plan();
      for (const bad of ["", "nope", "gat1.only", "gat2.a.b", "gat1.a.b.c"]) {
        expect(await adapterOver(store).approve(p, bad)).toEqual({ ok: false, reason: "APPROVAL_MALFORMED" });
      }
    });

    it("refuses correctly signed claims carrying an unknown field", async () => {
      const p = plan();
      const token = issueApprovalToken(KEY, { ...claimsFor(p), extra: "x" } as unknown as ApprovalClaimsInput);
      expect(await adapterOver(store).approve(p, token)).toEqual({ ok: false, reason: "APPROVAL_MALFORMED" });
    });

    it("rejects a short signing key", () => {
      expect(() => createApprovalAdapter({ store, key: Buffer.alloc(8), audience: AUDIENCE, now: () => NOW })).toThrow();
      expect(() => issueApprovalToken(Buffer.alloc(8), claimsFor(plan()))).toThrow();
    });
  });

  describe("persistence", () => {
    it("never stores the token or the key", async () => {
      const p = plan();
      const token = issue(p);
      await adapterOver(store).approve(p, token);
      const dir = path.join(root, "home", "approvals");
      const files = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
      expect(files).toHaveLength(1);
      const text = fs.readFileSync(path.join(dir, files[0]!), "utf8");
      const tokenId = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")).tokenId as string;
      expect(text).not.toContain(token);
      expect(text).not.toContain(tokenId);
      expect(text).not.toContain(KEY.toString("hex"));
      expect(text).toContain(p.planDigest);
    });

    it("fails closed when the consumption record is quarantined", async () => {
      const p = plan();
      const token = issue(p);
      const adapter = adapterOver(store);
      const first = await adapter.approve(p, token);
      expect(first.ok).toBe(true);
      const approvalId = first.ok ? first.approvalId : "";
      await store.quarantine(`approvals/${approvalId}.json`, "test corruption");
      expect(await adapter.approve(p, token)).toEqual({ ok: false, reason: "APPROVAL_STATE_UNREADABLE" });
    });
  });
});
