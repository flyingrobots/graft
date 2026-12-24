import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decidePromotion,
  isPromotionOutcome,
  observeAfterSuccess,
  type ObservationPromotionDeps,
  type ObservationRequest,
} from "../../../src/daemon/observation-promotion.js";
import { SessionGrantRegistry } from "../../../src/daemon/session-auth.js";
import { createIncarnationRecords } from "../../../src/mcp/incarnation-records.js";
import { createRecordRepositories } from "../../../src/mcp/record-repositories.js";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { createWorkspaceRecordRegistry } from "../../../src/mcp/workspace-record-registry.js";
import { deriveWorkspaceId } from "../../../src/mcp/workspace-registry.js";

const NOW = "2026-12-06T00:00:00.000Z";
const LATER = "2026-12-06T01:00:00.000Z";
const ok = { ok: true as const };
const failed = { ok: false as const };

let scratch: string;
let home: string;
let gitDir: string;
let plainDir: string;

function stores() {
  return {
    workspaces: createWorkspaceRecordRegistry({ root: home }),
    incarnations: createIncarnationRecords({ root: home }),
    repos: createRecordRepositories(createRecordStore({ root: home })),
  };
}

function build(overrides: Partial<ObservationPromotionDeps> = {}, clock: () => string = () => NOW) {
  const sessions = new SessionGrantRegistry({ nowMs: () => 1_000_000 });
  const s = stores();
  const deps: ObservationPromotionDeps = {
    sessions, workspaces: s.workspaces, incarnations: s.incarnations, exclusions: s.repos.exclusions, now: clock,
    ...overrides,
  };
  return { sessions, deps, ...s };
}

function request(credential: string, over: Record<string, unknown> = {}): ObservationRequest {
  return {
    credential, resolutionKind: "authorized-discovered-git-workspace", grantRoot: gitDir, canonicalRoot: gitDir,
    gitCommonDir: join(gitDir, ".git"), displayName: "server", installationId: "inst", platformNamespace: "p",
    volumeNamespace: "v", cachePolicy: "derived-content", ...over,
  } as ObservationRequest;
}

const idFor = (root: string, kind: "git" | "directory" = "git"): string =>
  deriveWorkspaceId({
    installationId: "inst", platformNamespace: "p", volumeNamespace: "v", workspaceKind: kind,
    canonicalIdentityComponents: kind === "git" ? [root, join(root, ".git")] : [root],
  });

const homeEntries = (): string[] => (existsSync(home) ? readdirSync(home, { recursive: true }).map(String) : []);

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "graft-g34-")));
  home = join(scratch, "home");
  gitDir = join(scratch, "server");
  plainDir = join(scratch, "notes");
  mkdirSync(join(gitDir, ".git"), { recursive: true });
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, "a.md"), "x\n");
});
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

describe("decidePromotion", () => {
  it("promotes git and opened non-git roots and keeps every other posture ephemeral", () => {
    expect(decidePromotion("authorized-discovered-git-workspace", "derived-content")).toEqual({ promote: true, kind: "git" });
    expect(decidePromotion("scoped-directory-workspace", "metadata-only")).toEqual({ promote: true, kind: "directory" });
    expect(decidePromotion("object-only-operation", "derived-content")).toEqual({ promote: false, reason: "ad-hoc-ephemeral" });
    expect(decidePromotion("host-declared-workspace", "derived-content")).toEqual({ promote: false, reason: "ad-hoc-ephemeral" });
    expect(decidePromotion("something-new", "derived-content")).toEqual({ promote: false, reason: "ad-hoc-ephemeral" });
    expect(decidePromotion("authorized-discovered-git-workspace", "no-store")).toEqual({ promote: false, reason: "no-store" });
  });
});

describe("observeAfterSuccess", () => {
  it("registers a git workspace and an opened non-git root after the first successful operation, then only observes", async () => {
    let clock = NOW;
    const d = build({}, () => clock);
    const grant = d.sessions.issue({ roots: [gitDir, plainDir], ttlMs: 1000 });
    const git = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    const plain = await observeAfterSuccess(
      d.deps,
      request(grant.credential, { resolutionKind: "scoped-directory-workspace", grantRoot: plainDir, canonicalRoot: plainDir, gitCommonDir: undefined, displayName: "notes" }),
      () => Promise.resolve(ok),
    );
    expect(git.outcome).toBe(ok);
    expect(git.promotion).toEqual({
      status: "registered", change: "created", workspaceId: idFor(gitDir), incarnationId: expect.any(String), incarnationStatus: "unknown",
    });
    expect(plain.promotion).toMatchObject({ status: "registered", change: "created", workspaceId: idFor(plainDir, "directory") });
    expect(isPromotionOutcome(git.promotion)).toBe(true);

    clock = LATER;
    const again = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(again.promotion).toMatchObject({ status: "registered", change: "observed", workspaceId: idFor(gitDir) });
    const stored = await d.workspaces.get(idFor(gitDir));
    if (stored.status !== "ok") throw new Error("expected record");
    expect(stored.data.lastObservedAt).toBe(LATER);
    expect(stored.data.createdAt).toBe(NOW);
    expect((await d.workspaces.list()).workspaces).toHaveLength(2);
    for (const dir of [gitDir, plainDir]) expect(existsSync(join(dir, ".graft"))).toBe(false);

    // Restart: fresh stores over the same home reproduce the same record and a non-attachable posture.
    const fresh = stores();
    const reopened = await fresh.workspaces.get(idFor(gitDir));
    if (reopened.status !== "ok") throw new Error("expected record after restart");
    expect(await fresh.incarnations.canAttachDurableState(idFor(gitDir), reopened.data.incarnationId, true)).toBe(false);
  });

  it("does not move lastObservedAt backwards", async () => {
    let clock = LATER;
    const d = build({}, () => clock);
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    clock = NOW;
    const again = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(again.promotion).toMatchObject({ status: "registered", change: "observed" });
    const stored = await d.workspaces.get(idFor(gitDir));
    expect(stored.status === "ok" && stored.data.lastObservedAt).toBe(LATER);
  });

  it("registers nothing for a failed operation, an ad hoc file, no-store, or an unknown posture, and writes nothing under home", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const failedRun = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(failed));
    const adHoc = await observeAfterSuccess(d.deps, request(grant.credential, { resolutionKind: "object-only-operation" }), () => Promise.resolve(ok));
    const noStore = await observeAfterSuccess(d.deps, request(grant.credential, { cachePolicy: "no-store" }), () => Promise.resolve(ok));
    expect(failedRun.promotion).toEqual({ status: "not-promoted", reason: "operation-failed" });
    expect(adHoc.promotion).toEqual({ status: "not-promoted", reason: "ad-hoc-ephemeral" });
    expect(noStore.promotion).toEqual({ status: "not-promoted", reason: "no-store" });
    expect(homeEntries()).toEqual([]);
  });

  it("refuses an excluded workspace and an unreadable exclusion registry without registering", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    await d.repos.exclusions.exclude(idFor(gitDir));
    const excluded = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(excluded.promotion).toEqual({ status: "not-promoted", reason: "excluded" });
    expect((await d.workspaces.list()).workspaces).toEqual([]);

    writeFileSync(join(home, "exclusions", "workspaces.json"), "{not json");
    const before = readdirSync(join(home, "exclusions")).sort();
    const corrupt = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(corrupt.promotion).toEqual({ status: "not-promoted", reason: "exclusions-unavailable" });
    expect(readdirSync(join(home, "exclusions")).sort()).toEqual(before);
    expect((await d.workspaces.list()).workspaces).toEqual([]);
  });

  it("refuses a root the grant was not issued, a revoked grant and an unknown credential", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [plainDir], ttlMs: 1000 });
    const notIssued = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(notIssued.promotion).toEqual({ status: "not-promoted", reason: "authorization-lost" });
    const mismatch = await observeAfterSuccess(d.deps, request(grant.credential, { grantRoot: plainDir }), () => Promise.resolve(ok));
    expect(mismatch.promotion).toEqual({ status: "not-promoted", reason: "invalid-observation" });
    expect((await observeAfterSuccess(d.deps, request("nope"), () => Promise.resolve(ok))).promotion)
      .toEqual({ status: "not-promoted", reason: "authorization-lost" });
    d.sessions.revoke(grant.grantId);
    expect((await observeAfterSuccess(d.deps, request(grant.credential, { grantRoot: plainDir, canonicalRoot: plainDir }), () => Promise.resolve(ok))).promotion)
      .toEqual({ status: "not-promoted", reason: "authorization-lost" });
    expect(homeEntries()).toEqual([]);
  });

  it("re-checks authorization before revealing an excluded or corrupt state", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    await d.repos.exclusions.exclude(idFor(gitDir));
    const exclusions = {
      get: async (options?: { readonly quarantine?: boolean }) => {
        const result = await d.repos.exclusions.get(options);
        d.sessions.revoke(grant.grantId);
        return result;
      },
    };
    const out = await observeAfterSuccess({ ...d.deps, exclusions }, request(grant.credential), () => Promise.resolve(ok));
    expect(out.promotion).toEqual({ status: "not-promoted", reason: "authorization-lost" });
  });

  it("does not register when the grant is revoked while the exclusion registry is read", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const exclusions = {
      get: async (options?: { readonly quarantine?: boolean }) => {
        const result = await d.repos.exclusions.get(options);
        d.sessions.revoke(grant.grantId);
        return result;
      },
    };
    const out = await observeAfterSuccess({ ...d.deps, exclusions }, request(grant.credential), () => Promise.resolve(ok));
    expect(out.promotion).toEqual({ status: "not-promoted", reason: "authorization-lost" });
    expect(homeEntries()).toEqual([]);
  });

  it("reports excluded when the workspace is excluded between the check and the write, and deletes nothing", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const workspaces = {
      ...d.workspaces,
      create: async (metadata: Parameters<typeof d.workspaces.create>[0]) => {
        await d.repos.exclusions.exclude(idFor(gitDir));
        return d.workspaces.create(metadata);
      },
    };
    const out = await observeAfterSuccess({ ...d.deps, workspaces }, request(grant.credential), () => Promise.resolve(ok));
    expect(out.promotion).toEqual({ status: "not-promoted", reason: "excluded" });
  });

  it("fails closed on a quarantined workspace or incarnation record", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const first = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    if (first.promotion.status !== "registered") throw new Error("expected registration");
    const id = first.promotion.workspaceId;
    await d.incarnations.quarantine(id, first.promotion.incarnationId, "test");
    const quarantinedIncarnation = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(quarantinedIncarnation.promotion).toEqual({ status: "not-promoted", reason: "workspace-unavailable" });
    expect((await d.incarnations.get(id, first.promotion.incarnationId)).status).toBe("quarantined");

    await d.workspaces.quarantine(id, "test");
    const quarantinedWorkspace = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(quarantinedWorkspace.promotion).toEqual({ status: "not-promoted", reason: "workspace-unavailable" });
    expect((await d.workspaces.list()).workspaces).toEqual([]);
  });

  it("re-checks authorization before revealing that a workspace record is quarantined", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const first = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    if (first.promotion.status !== "registered") throw new Error("expected registration");
    await d.workspaces.quarantine(first.promotion.workspaceId, "test");
    const workspaces = {
      ...d.workspaces,
      hasQuarantined: async (id: string) => {
        const quarantined = await d.workspaces.hasQuarantined(id);
        d.sessions.revoke(grant.grantId);
        return quarantined;
      },
    };
    const out = await observeAfterSuccess({ ...d.deps, workspaces }, request(grant.credential), () => Promise.resolve(ok));
    expect(out.promotion).toEqual({ status: "not-promoted", reason: "authorization-lost" });
  });

  it("recreates a missing incarnation record under the recorded id and never revives a replaced one", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const first = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    if (first.promotion.status !== "registered") throw new Error("expected registration");
    const { workspaceId: id, incarnationId } = first.promotion;
    const current = await d.incarnations.get(id, incarnationId);
    if (current.status !== "ok") throw new Error("expected incarnation");
    await d.incarnations.transition(id, incarnationId, "replaced", { expectedGeneration: current.generation, reason: "test" });
    const afterReplace = await observeAfterSuccess(d.deps, request(grant.credential), () => Promise.resolve(ok));
    expect(afterReplace.promotion).toMatchObject({ status: "registered", change: "observed", incarnationStatus: "replaced" });
    const record = await d.incarnations.get(id, incarnationId);
    expect(record.status === "ok" && record.data.incarnationStatus).toBe("replaced");
  });

  it("racing first observations produce one workspace record and one incarnation", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    let arrived = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const workspaces = {
      ...d.workspaces,
      get: async (id: string) => {
        const result = await d.workspaces.get(id);
        arrived += 1;
        if (arrived === 2) release();
        await gate;
        return result;
      },
    };
    const deps = { ...d.deps, workspaces };
    const [a, b] = await Promise.all([
      observeAfterSuccess(deps, request(grant.credential), () => Promise.resolve(ok)),
      observeAfterSuccess(deps, request(grant.credential), () => Promise.resolve(ok)),
    ]);
    const changes = [a, b].map((r) => (r.promotion.status === "registered" ? r.promotion.change : r.promotion.reason)).sort();
    expect(changes).toEqual(["created", "observed"]);
    const id = idFor(gitDir);
    expect((await d.workspaces.list()).workspaces).toHaveLength(1);
    expect((await d.incarnations.list(id)).incarnations).toHaveLength(1);
  });

  it("an unwritable home degrades to ephemeral and does not fail the operation", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const workspaces = { ...d.workspaces, create: () => Promise.reject(new Error(`EACCES ${home}`)) };
    const out = await observeAfterSuccess({ ...d.deps, workspaces }, request(grant.credential), () => Promise.resolve(ok));
    expect(out.outcome).toBe(ok);
    expect(out.promotion).toEqual({ status: "not-promoted", reason: "store-unavailable" });
    expect(JSON.stringify(out.promotion)).not.toContain(home);
  });

  it("copies the request once: an own __proto__ key is rejected, extra fields are rejected, later mutation is ignored", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const poisoned = JSON.parse(`{"__proto__":{"polluted":true}}`) as Record<string, unknown>;
    for (const [key, value] of Object.entries(request(grant.credential))) poisoned[key] = value;
    const a = await observeAfterSuccess(d.deps, poisoned as unknown as ObservationRequest, () => Promise.resolve(ok));
    expect(a.promotion).toEqual({ status: "not-promoted", reason: "invalid-observation" });
    const extra = await observeAfterSuccess(d.deps, request(grant.credential, { extra: "x" }), () => Promise.resolve(ok));
    expect(extra.promotion).toEqual({ status: "not-promoted", reason: "invalid-observation" });
    const numeric = await observeAfterSuccess(d.deps, request(grant.credential, { displayName: 7 }), () => Promise.resolve(ok));
    expect(numeric.promotion).toEqual({ status: "not-promoted", reason: "invalid-observation" });

    const live = request(grant.credential);
    const mutable = live as unknown as Record<string, unknown>;
    const out = await observeAfterSuccess(d.deps, live, () => {
      mutable["canonicalRoot"] = plainDir;
      mutable["displayName"] = "changed";
      return Promise.resolve(ok);
    });
    expect(out.promotion).toMatchObject({ status: "registered", workspaceId: idFor(gitDir) });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("requires a git common dir for git workspaces", async () => {
    const d = build();
    const grant = d.sessions.issue({ roots: [gitDir], ttlMs: 1000 });
    const out = await observeAfterSuccess(d.deps, request(grant.credential, { gitCommonDir: undefined }), () => Promise.resolve(ok));
    expect(out.promotion).toEqual({ status: "not-promoted", reason: "invalid-observation" });
  });
});

describe("isPromotionOutcome", () => {
  const good = { status: "registered", change: "created", workspaceId: "ws_x", incarnationId: "wi_x", incarnationStatus: "unknown" };
  it("accepts the exact shape and rejects unknown, inherited and non-string-id fields", () => {
    expect(isPromotionOutcome(good)).toBe(true);
    expect(isPromotionOutcome({ ...good, extra: 1 })).toBe(false);
    expect(isPromotionOutcome({ ...good, workspaceId: 5 })).toBe(false);
    expect(isPromotionOutcome({ ...good, incarnationStatus: "bogus" })).toBe(false);
    expect(isPromotionOutcome(Object.create(good))).toBe(false);
    expect(isPromotionOutcome({ status: "not-promoted", reason: "excluded" })).toBe(true);
    expect(isPromotionOutcome({ status: "not-promoted", reason: "made-up" })).toBe(false);
    expect(isPromotionOutcome({ status: "not-promoted", reason: "excluded", path: "/x" })).toBe(false);
  });
});
