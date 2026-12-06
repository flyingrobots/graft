import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IncarnationTransitionError,
  createIncarnationRecords,
  type IncarnationRecord,
  type IncarnationStatus,
} from "../../../src/mcp/incarnation-records.js";
import { RecordGenerationConflictError } from "../../../src/mcp/record-store.js";
import { generateTypedId } from "../../../src/identity/id-codec.js";

const WS = generateTypedId("workspace");
const WI_A = generateTypedId("incarnation");
const WI_B = generateTypedId("incarnation");
const NOW = "2026-12-06T00:00:00.000Z";

function rec(incarnationId: string, status: IncarnationStatus, extra: Record<string, unknown> = {}): IncarnationRecord {
  return {
    schemaVersion: 1,
    workspaceId: WS,
    incarnationId,
    incarnationStatus: status,
    evidence: { canonicalRoot: "/work/graft", repositoryFingerprint: "fp1" },
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  } as IncarnationRecord;
}

async function gen(records: ReturnType<typeof createIncarnationRecords>, id: string): Promise<number> {
  const got = await records.get(WS, id);
  if (got.status !== "ok") throw new Error(`expected ok, got ${got.status}`);
  return got.generation;
}

describe("incarnation records", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-wi-")));
    home = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("creates a record and reopens it from a fresh store (restart)", async () => {
    expect(await createIncarnationRecords({ root: home }).create(rec(WI_A, "confirmed"))).toEqual({ status: "created" });
    const reopened = createIncarnationRecords({ root: home });
    expect(await reopened.get(WS, WI_A)).toMatchObject({ status: "ok", data: rec(WI_A, "confirmed") });
    expect(fs.existsSync(path.join(home, "workspaces", WS, "incarnations", WI_A, "metadata.json"))).toBe(true);
    const listed = await reopened.list(WS);
    expect(listed.incarnations).toEqual([rec(WI_A, "confirmed")]);
  });

  it("keeps the first record on duplicate create", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "confirmed"));
    expect(await records.create(rec(WI_A, "unknown"))).toEqual({ status: "exists" });
    const got = await records.get(WS, WI_A);
    expect(got.status === "ok" && got.data.incarnationStatus).toBe("confirmed");
  });

  it("refuses malformed ids and records and creates nothing", async () => {
    const records = createIncarnationRecords({ root: home });
    await expect(records.get("../x", WI_A)).rejects.toThrow();
    await expect(records.get(WS, "wi_../../x")).rejects.toThrow();
    await expect(records.create(rec("wi_current", "confirmed"))).rejects.toThrow();
    await expect(records.create(rec(WI_A, "bogus" as IncarnationStatus))).rejects.toThrow();
    await expect(records.create(rec(WI_A, "confirmed", { extra: 1 }))).rejects.toThrow();
    await expect(records.create(rec(WI_A, "confirmed", { workspaceId: "ws_short" }))).rejects.toThrow();
    expect(fs.existsSync(home)).toBe(false);
  });

  it("allows durable attachment only for confirmed", async () => {
    const records = createIncarnationRecords({ root: home });
    const ids = new Map<IncarnationStatus, string>();
    for (const status of ["confirmed", "suspect", "replaced", "unknown"] as const) {
      const id = generateTypedId("incarnation");
      ids.set(status, id);
      await records.create(rec(id, status));
    }
    for (const [status, id] of ids) {
      expect(await records.canAttachDurableState(WS, id)).toBe(status === "confirmed");
    }
    expect(await records.canAttachDurableState(WS, generateTypedId("incarnation"))).toBe(false);
  });

  it("transitions posture, persists it, and refuses illegal moves", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "unknown"));
    await records.transition(WS, WI_A, "confirmed", { expectedGeneration: await gen(records, WI_A), reason: "validated", now: NOW });
    await records.transition(WS, WI_A, "suspect", { expectedGeneration: await gen(records, WI_A), reason: "weak signal" });
    const reopened = createIncarnationRecords({ root: home });
    const got = await reopened.get(WS, WI_A);
    expect(got).toMatchObject({ status: "ok", data: { incarnationStatus: "suspect", statusReason: "weak signal" } });
    await reopened.transition(WS, WI_A, "replaced", { expectedGeneration: await gen(reopened, WI_A), reason: "mismatch" });
    for (const to of ["confirmed", "suspect", "unknown", "replaced"] as const) {
      await expect(
        reopened.transition(WS, WI_A, to, { expectedGeneration: await gen(reopened, WI_A), reason: "x" }),
      ).rejects.toBeInstanceOf(IncarnationTransitionError);
    }
    await expect(
      reopened.transition(WS, generateTypedId("incarnation"), "confirmed", { expectedGeneration: 1, reason: "x" }),
    ).rejects.toThrow();
  });

  it("refuses a transition with a stale generation", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "unknown"));
    const stale = await gen(records, WI_A);
    await records.transition(WS, WI_A, "confirmed", { expectedGeneration: stale, reason: "a" });
    await expect(
      records.transition(WS, WI_A, "suspect", { expectedGeneration: stale, reason: "b" }),
    ).rejects.toBeInstanceOf(RecordGenerationConflictError);
    const got = await records.get(WS, WI_A);
    expect(got.status === "ok" && got.data.incarnationStatus).toBe("confirmed");
  });

  it("lets exactly one of many concurrent creates win", async () => {
    const stores = Array.from({ length: 8 }, () => createIncarnationRecords({ root: home }));
    const results = await Promise.all(stores.map((s, i) => s.create(rec(WI_A, "unknown", { statusReason: `w${String(i)}` }))));
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.status === "exists")).toHaveLength(7);
  });

  it("lets exactly one of many concurrent transitions win", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "unknown"));
    const expectedGeneration = await gen(records, WI_A);
    const targets = ["confirmed", "suspect", "replaced", "confirmed", "suspect", "replaced"] as const;
    const settled = await Promise.allSettled(
      targets.map((to, i) =>
        createIncarnationRecords({ root: home }).transition(WS, WI_A, to, { expectedGeneration, reason: `r${String(i)}` })),
    );
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    for (const s of settled) {
      if (s.status === "rejected") expect(s.reason).toBeInstanceOf(RecordGenerationConflictError);
    }
  });

  it("replaces an incarnation: old is retired, new links back and cannot attach until confirmed", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "confirmed"));
    expect(await records.replace(WS, WI_A, rec(WI_B, "unknown"), "same path, new checkout")).toEqual({ status: "replaced" });
    const reopened = createIncarnationRecords({ root: home });
    const oldRec = await reopened.get(WS, WI_A);
    const newRec = await reopened.get(WS, WI_B);
    expect(oldRec).toMatchObject({ status: "ok", data: { incarnationStatus: "replaced" } });
    expect(newRec).toMatchObject({ status: "ok", data: { incarnationStatus: "unknown", previousIncarnationId: WI_A } });
    expect(await reopened.canAttachDurableState(WS, WI_A)).toBe(false);
    expect(await reopened.canAttachDurableState(WS, WI_B)).toBe(false);
  });

  it("completes an interrupted replace by repeating it", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "confirmed"));
    // Crash after step one: old is retired, new never written.
    await records.transition(WS, WI_A, "replaced", { expectedGeneration: await gen(records, WI_A), reason: "mismatch" });
    expect((await records.get(WS, WI_B)).status).toBe("absent");
    const restarted = createIncarnationRecords({ root: home });
    expect(await restarted.replace(WS, WI_A, rec(WI_B, "unknown"), "mismatch")).toEqual({ status: "replaced" });
    expect(await restarted.get(WS, WI_B)).toMatchObject({ status: "ok", data: { previousIncarnationId: WI_A } });
    // Repeating once more is harmless.
    expect(await restarted.replace(WS, WI_A, rec(WI_B, "unknown"), "mismatch")).toEqual({ status: "replaced" });
  });

  it("binds a resumed replace to the successor it started with", async () => {
    const records = createIncarnationRecords({ root: home });
    const WI_C = generateTypedId("incarnation");
    await records.create(rec(WI_A, "confirmed"));
    await records.replace(WS, WI_A, rec(WI_B, "unknown"), "x");
    await expect(records.replace(WS, WI_A, rec(WI_C, "unknown"), "x")).rejects.toThrow();
    expect((await records.get(WS, WI_C)).status).toBe("absent");
    expect(await records.get(WS, WI_A)).toMatchObject({ data: { successorIncarnationId: WI_B } });
  });

  it("refuses a successor id held by an incarnation that is not its successor", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "confirmed"));
    await records.create(rec(WI_B, "confirmed"));
    await expect(records.replace(WS, WI_A, rec(WI_B, "unknown"), "x")).rejects.toThrow(/successor id/);
    expect(await records.get(WS, WI_B)).toMatchObject({ data: { incarnationStatus: "confirmed" } });
  });

  it("does not recreate a quarantined incarnation, by create or by replace", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "suspect"));
    await records.quarantine(WS, WI_A, "operator");
    await expect(records.create(rec(WI_A, "confirmed"))).rejects.toThrow();
    expect(await records.canAttachDurableState(WS, WI_A)).toBe(false);
    const WI_C = generateTypedId("incarnation");
    await records.create(rec(WI_C, "confirmed"));
    await records.quarantine(WS, WI_B, "none").catch(() => undefined);
    await records.create(rec(WI_B, "unknown"));
    await records.quarantine(WS, WI_B, "operator");
    await expect(records.replace(WS, WI_C, rec(WI_B, "unknown"), "x")).rejects.toThrow();
    expect(await records.canAttachDurableState(WS, WI_B)).toBe(false);
  });

  it("refuses to replace an incarnation that does not exist or with a conflicting successor", async () => {
    const records = createIncarnationRecords({ root: home });
    await expect(records.replace(WS, WI_A, rec(WI_B, "unknown"), "x")).rejects.toThrow();
    await records.create(rec(WI_A, "confirmed"));
    await expect(records.replace(WS, WI_A, rec(WI_A, "unknown"), "x")).rejects.toThrow();
    expect(await records.canAttachDurableState(WS, WI_A)).toBe(true);
    expect((await records.get(WS, WI_B)).status).toBe("absent");
  });

  it("quarantines a record: hidden, bytes kept, attachment refused", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "confirmed"));
    const result = await records.quarantine(WS, WI_A, "operator");
    expect(result.status).toBe("quarantined");
    if (result.status === "quarantined") expect(fs.existsSync(result.quarantinePath)).toBe(true);
    expect(await records.get(WS, WI_A)).toMatchObject({ status: "quarantined" });
    expect(await records.canAttachDurableState(WS, WI_A)).toBe(false);
    expect(await records.quarantine(WS, WI_A, "again")).toEqual({ status: "absent" });
  });

  it("quarantines a corrupt or mis-identified record on read and refuses attachment", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "confirmed"));
    const file = path.join(home, "workspaces", WS, "incarnations", WI_A, "metadata.json");
    fs.writeFileSync(file, "{ not json");
    expect(await records.canAttachDurableState(WS, WI_A)).toBe(false);
    expect((await createIncarnationRecords({ root: home }).get(WS, WI_A)).status).toBe("quarantined");
    await records.create(rec(WI_B, "confirmed"));
    fs.copyFileSync(
      path.join(home, "workspaces", WS, "incarnations", WI_B, "metadata.json"),
      file,
    );
    expect((await records.get(WS, WI_A)).status).toBe("quarantined");
  });

  it("writes only under the Graft home root", async () => {
    const records = createIncarnationRecords({ root: home });
    await records.create(rec(WI_A, "confirmed"));
    expect(fs.readdirSync(root)).toEqual(["home"]);
  });
});
