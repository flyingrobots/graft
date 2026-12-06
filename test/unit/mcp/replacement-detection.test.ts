import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTypedId } from "../../../src/identity/id-codec.js";
import {
  createIncarnationRecords,
  type IncarnationRecord,
  type IncarnationStatus,
} from "../../../src/mcp/incarnation-records.js";
import {
  classifyIncarnationEvidence,
  createReplacementDetector,
} from "../../../src/mcp/replacement-detection.js";

const WS = generateTypedId("workspace");
const WI = generateTypedId("incarnation");
const NOW = "2026-12-06T00:00:00.000Z";
const RECORDED = { canonicalRoot: "/work/graft", gitCommonDir: "/work/graft/.git", repositoryFingerprint: "fp-1" };

function rec(status: IncarnationStatus, evidence: Record<string, string> = RECORDED): IncarnationRecord {
  return {
    schemaVersion: 1,
    workspaceId: WS,
    incarnationId: WI,
    incarnationStatus: status,
    evidence,
    createdAt: NOW,
    updatedAt: NOW,
  } as IncarnationRecord;
}

describe("classifyIncarnationEvidence", () => {
  it("confirms only a full positive match", () => {
    expect(classifyIncarnationEvidence(RECORDED, { ...RECORDED }).status).toBe("confirmed");
  });
  it("replaces on a fingerprint mismatch even if the root is identical", () => {
    expect(classifyIncarnationEvidence(RECORDED, { ...RECORDED, repositoryFingerprint: "fp-2" }).status).toBe("replaced");
  });
  it("is unknown when observation is absent or a fingerprint is missing on either side", () => {
    expect(classifyIncarnationEvidence(RECORDED, null).status).toBe("unknown");
    expect(classifyIncarnationEvidence(RECORDED, { canonicalRoot: RECORDED.canonicalRoot }).status).toBe("unknown");
    expect(classifyIncarnationEvidence({ canonicalRoot: "/work/graft" }, { ...RECORDED }).status).toBe("unknown");
    expect(classifyIncarnationEvidence({ canonicalRoot: "/work/graft" }, { canonicalRoot: "/work/graft" }).status).toBe("unknown");
    expect(
      classifyIncarnationEvidence({ canonicalRoot: "/w", repositoryFingerprint: "a" }, { canonicalRoot: "/w" }).status,
    ).toBe("unknown");
  });
  it("is suspect when the fingerprint matches but another signal conflicts", () => {
    expect(classifyIncarnationEvidence(RECORDED, { ...RECORDED, gitCommonDir: "/elsewhere/.git" }).status).toBe("suspect");
    expect(classifyIncarnationEvidence(RECORDED, { ...RECORDED, canonicalRoot: "/work/other" }).status).toBe("suspect");
  });
  it("never confirms on matching remotes alone (extra signals are refused)", () => {
    expect(() => classifyIncarnationEvidence(RECORDED, { ...RECORDED, remote: "git@x" } as never)).toThrow(TypeError);
  });
  it("refuses inherited, accessor, non-string and non-plain evidence", () => {
    const inherited = Object.create({ canonicalRoot: "/work/graft" }) as never;
    expect(() => classifyIncarnationEvidence(RECORDED, inherited)).toThrow(TypeError);
    const accessor = {} as Record<string, unknown>;
    Object.defineProperty(accessor, "canonicalRoot", { get: () => "/work/graft", enumerable: true });
    expect(() => classifyIncarnationEvidence(RECORDED, accessor as never)).toThrow(TypeError);
    expect(() => classifyIncarnationEvidence(RECORDED, { canonicalRoot: 5 } as never)).toThrow(TypeError);
    expect(() => classifyIncarnationEvidence(RECORDED, [] as never)).toThrow(TypeError);
    expect(() => classifyIncarnationEvidence(RECORDED, new Map() as never)).toThrow(TypeError);
  });
});

describe("replacement detector", () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-g86-")));
    home = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function seed(status: IncarnationStatus, evidence?: Record<string, string>): Promise<void> {
    await createIncarnationRecords({ root: home }).create(rec(status, evidence));
  }
  async function posture(): Promise<string> {
    const got = await createIncarnationRecords({ root: home }).get(WS, WI);
    return got.status === "ok" ? got.data.incarnationStatus : got.status;
  }

  it("allows durable attachment only when confirmed", async () => {
    await seed("confirmed");
    const detector = createReplacementDetector({ root: home });
    expect(await detector.detect(WS, WI, { ...RECORDED })).toMatchObject({ status: "confirmed", durableAttachment: "allowed" });
    expect(await detector.canAttachDurableState(WS, WI, { ...RECORDED })).toBe(true);
    for (const observed of [null, { canonicalRoot: "/work/graft" }, { ...RECORDED, gitCommonDir: "/x" }, { ...RECORDED, repositoryFingerprint: "z" }]) {
      const fresh = createReplacementDetector({ root: home });
      expect(await fresh.canAttachDurableState(WS, WI, observed)).toBe(false);
    }
  });

  it("reports WORKSPACE_REPLACED and persists replaced across restart", async () => {
    await seed("confirmed");
    const result = await createReplacementDetector({ root: home }).detect(WS, WI, { ...RECORDED, repositoryFingerprint: "fp-2" });
    expect(result).toMatchObject({
      status: "replaced",
      durableAttachment: "blocked",
      reason: "WORKSPACE_REPLACED",
      workspaceId: WS,
      previousIncarnationId: WI,
    });
    expect(await posture()).toBe("replaced");
    // restart: even matching evidence cannot bring it back
    const restarted = createReplacementDetector({ root: home });
    expect(await restarted.detect(WS, WI, { ...RECORDED })).toMatchObject({ status: "replaced", durableAttachment: "blocked" });
    expect(await posture()).toBe("replaced");
  });

  it("never raises trust: suspect stays suspect on a later full match", async () => {
    await seed("confirmed");
    const detector = createReplacementDetector({ root: home });
    expect((await detector.detect(WS, WI, { ...RECORDED, gitCommonDir: "/x" })).status).toBe("suspect");
    expect((await detector.detect(WS, WI, { ...RECORDED })).status).toBe("suspect");
    expect(await posture()).toBe("suspect");
    expect((await detector.detect(WS, WI, { ...RECORDED, repositoryFingerprint: "q" })).status).toBe("replaced");
  });

  it("validates unknown to confirmed on a full match, and keeps unknown on weak evidence", async () => {
    await seed("unknown");
    const detector = createReplacementDetector({ root: home });
    expect((await detector.detect(WS, WI, { canonicalRoot: "/work/graft" })).status).toBe("unknown");
    expect(await posture()).toBe("unknown");
    expect((await detector.detect(WS, WI, { ...RECORDED })).status).toBe("confirmed");
    expect(await posture()).toBe("confirmed");
  });

  it("a recorded replaced posture is final", async () => {
    await seed("replaced");
    expect(await createReplacementDetector({ root: home }).canAttachDurableState(WS, WI, { ...RECORDED })).toBe(false);
  });

  it("blocks and writes nothing for an absent or quarantined record", async () => {
    const detector = createReplacementDetector({ root: home });
    expect(await detector.detect(WS, WI, { ...RECORDED })).toMatchObject({ status: "unknown", durableAttachment: "blocked" });
    await seed("confirmed");
    const file = path.join(home, "workspaces", WS, "incarnations", WI, "metadata.json");
    fs.writeFileSync(file, "{not json");
    const result = await createReplacementDetector({ root: home }).detect(WS, WI, { ...RECORDED });
    expect(result).toMatchObject({ status: "unknown", durableAttachment: "blocked" });
    expect(await createReplacementDetector({ root: home }).canAttachDurableState(WS, WI, { ...RECORDED })).toBe(false);
  });

  it("refuses a record whose inner ids do not match its key", async () => {
    await seed("confirmed");
    const other = generateTypedId("incarnation");
    const dir = path.join(home, "workspaces", WS, "incarnations");
    fs.cpSync(path.join(dir, WI), path.join(dir, other), { recursive: true });
    const result = await createReplacementDetector({ root: home }).detect(WS, other, { ...RECORDED });
    expect(result).toMatchObject({ status: "unknown", durableAttachment: "blocked" });
  });

  it("rejects malformed observed evidence without touching the record", async () => {
    await seed("confirmed");
    const detector = createReplacementDetector({ root: home });
    await expect(detector.detect(WS, WI, { ...RECORDED, extra: "x" } as never)).rejects.toThrow(TypeError);
    await expect(detector.detect(WS, WI, { canonicalRoot: 1 } as never)).rejects.toThrow(TypeError);
    await expect(detector.detect(5 as never, WI, { ...RECORDED })).rejects.toThrow();
    expect(await posture()).toBe("confirmed");
  });

  it("does not re-read the caller's object after validation", async () => {
    await seed("confirmed");
    const observed = { ...RECORDED };
    const result = createReplacementDetector({ root: home }).detect(WS, WI, observed);
    observed.repositoryFingerprint = "mutated-after-call";
    expect((await result).status).toBe("confirmed");
  });

  it("converges concurrent detectors deterministically, and a stale writer cannot lower caution", async () => {
    await seed("confirmed");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const atSeam = new Promise<void>((resolve) => { reached = resolve; });
    // A computes "suspect" from generation 1 and pauses right before its write.
    const slow = createReplacementDetector({
      root: home,
      detectorHooks: { beforeTransition: async () => { reached(); await gate; } },
    });
    const a = slow.detect(WS, WI, { ...RECORDED, gitCommonDir: "/x" });
    await atSeam;
    // B moves the record to replaced while A is paused.
    const b = await createReplacementDetector({ root: home }).detect(WS, WI, { ...RECORDED, repositoryFingerprint: "fp-2" });
    expect(b.status).toBe("replaced");
    release();
    const resultA = await a;
    expect(resultA.status).toBe("replaced");
    expect(await posture()).toBe("replaced");
  });
});
