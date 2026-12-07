import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRecordStore } from "../../../src/mcp/record-store.js";
import { inspectManagedStore } from "../../../src/mcp/store-diagnostics.js";
import { STORE_FORMAT_MAJOR, openManagedStore } from "../../../src/mcp/store-migration.js";
import { STORE_MIGRATIONS } from "../../../src/mcp/store-migrations.js";
import { createWorkspaceRecordRegistry, type WorkspaceMetadata } from "../../../src/mcp/workspace-record-registry.js";

const ID_A = "ws_abcdefghijklmnopqrstuvwxyz";
const ID_B = "ws_bcdefghijklmnopqrstuvwxyza";

function meta(workspaceId: string): WorkspaceMetadata {
  return {
    schemaVersion: 1,
    workspaceId,
    displayName: "SECRET-DISPLAY-NAME",
    canonicalRoot: "/work/secret-root",
    sanitizedRemotes: [],
    incarnationId: "wi_current",
    historyBindingIds: [],
    storage: { registry: "graft-managed", cache: "graft-managed" },
    createdAt: "2026-06-18T00:00:00.000Z",
    lastObservedAt: "2026-06-18T00:00:00.000Z",
    retention: { cachePolicy: "derived-content", workspaceBudgetBytes: 1024, ttlDays: 30 },
  };
}

/** Every entry under the root with its type, mode and content digest. */
function snapshot(dir: string, rel = ""): string[] {
  if (!fs.existsSync(dir)) return ["<missing>"];
  const out: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    const here = path.posix.join(rel, name);
    if (stat.isDirectory()) {
      out.push(`${here}/`, ...snapshot(full, here));
    } else {
      out.push(`${here} ${String(stat.mode)} ${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  }
  return out;
}

function writeRaw(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
}

function envelope(data: unknown): string {
  return JSON.stringify({ schemaVersion: 1, generation: 1, data });
}

describe("managed store diagnostics", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graft-diag-")));
    home = path.join(root, "home");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const inspect = () => inspectManagedStore(createRecordStore({ root: home }));
  const codes = (report: Awaited<ReturnType<typeof inspect>>) => report.findings.map((f) => f.code).sort();

  async function seedHealthy(): Promise<void> {
    await openManagedStore({ store: createRecordStore({ root: home }), steps: STORE_MIGRATIONS, identityVersion: 1 });
    const registry = createWorkspaceRecordRegistry({ root: home });
    await registry.create(meta(ID_A));
    await registry.create(meta(ID_B));
  }

  it("reports a missing root as uninitialized and creates nothing", async () => {
    const report = await inspect();
    expect(report.status).toBe("uninitialized");
    expect(report.findings).toEqual([]);
    expect(fs.existsSync(home)).toBe(false);
  });

  it("reports a populated migrated store as healthy with its workspace count", async () => {
    await seedHealthy();
    const report = await inspect();
    expect(report.status).toBe("healthy");
    expect(report.version).toMatchObject({ posture: "ok", major: STORE_FORMAT_MAJOR, relation: "current" });
    expect(report.identity.posture).toBe("ok");
    expect(report.workspaces).toEqual({ total: 2, ok: 2 });
    expect(report.findings).toEqual([]);
  });

  it("never changes a byte of the store, even when records are corrupt", async () => {
    await seedHealthy();
    writeRaw(path.join(home, "workspaces", ID_A, "metadata.json"), "{not json");
    writeRaw(path.join(home, "store", "migration-journal.json"), "garbage");
    const before = snapshot(home);
    await inspect();
    await inspect();
    expect(snapshot(home)).toEqual(before);
  });

  it("flags a malformed version marker as unsafe", async () => {
    await seedHealthy();
    writeRaw(path.join(home, "store", "version.json"), envelope({ major: "two" }));
    const report = await inspect();
    expect(report.status).toBe("unsafe");
    expect(report.version.posture).toBe("malformed");
    expect(codes(report)).toContain("VERSION_MALFORMED");
  });

  it("flags a missing marker that has a quarantined copy as quarantined, not absent", async () => {
    await seedHealthy();
    await createRecordStore({ root: home }).quarantine("store/version.json", "test");
    const report = await inspect();
    expect(report.status).toBe("unsafe");
    expect(report.version.posture).toBe("quarantined");
    expect(codes(report)).toContain("VERSION_QUARANTINED");
  });

  it("flags a newer store major as unsafe and an older one as attention", async () => {
    await seedHealthy();
    await createRecordStore({ root: home }).write("store/version.json", { major: STORE_FORMAT_MAJOR + 1, minor: 0 }, { expectedGeneration: 1 });
    const newer = await inspect();
    expect(newer.status).toBe("unsafe");
    expect(codes(newer)).toContain("STORE_MAJOR_NEWER");
    await createRecordStore({ root: home }).write("store/version.json", { major: STORE_FORMAT_MAJOR - 1, minor: 0 }, { expectedGeneration: 2 });
    const older = await inspect();
    expect(older.status).toBe("attention");
    expect(codes(older)).toContain("STORE_MAJOR_OLDER");
  });

  it("flags an interrupted migration journal as attention and a malformed journal as unsafe", async () => {
    await seedHealthy();
    const store = createRecordStore({ root: home });
    await store.write(
      "store/migration-journal.json",
      { phase: "begun", from: 1, to: 2, stepId: "identity-version-stamp", backups: [] },
      { expectedGeneration: 0 },
    );
    const pending = await inspect();
    expect(pending.status).toBe("attention");
    expect(pending.journal).toEqual({ posture: "ok", phase: "begun" });
    expect(codes(pending)).toContain("MIGRATION_PENDING");
    writeRaw(path.join(home, "store", "migration-journal.json"), "garbage");
    const bad = await inspect();
    expect(bad.status).toBe("unsafe");
    expect(codes(bad)).toContain("JOURNAL_MALFORMED");
  });

  it("flags a missing or mismatched identity record as unsafe", async () => {
    await seedHealthy();
    fs.rmSync(path.join(home, "store", "identity.json"));
    const missing = await inspect();
    expect(missing.status).toBe("unsafe");
    expect(codes(missing)).toContain("IDENTITY_MISSING");
    writeRaw(path.join(home, "store", "identity.json"), envelope({ identityVersion: 99 }));
    const mismatch = await inspect();
    expect(mismatch.status).toBe("unsafe");
    expect(codes(mismatch)).toContain("IDENTITY_VERSION_MISMATCH");
  });

  it("reports malformed, key-mismatched and quarantined workspace records by id", async () => {
    await seedHealthy();
    writeRaw(path.join(home, "workspaces", ID_A, "metadata.json"), envelope({ ...meta(ID_A), unknownField: 1 }));
    // A valid record stored under the wrong key must not pass.
    const wrongKey = "ws_cdefghijklmnopqrstuvwxyzab";
    writeRaw(path.join(home, "workspaces", wrongKey, "metadata.json"), envelope(meta(ID_B)));
    await createRecordStore({ root: home }).quarantine(`workspaces/${ID_B}/metadata.json`, "test");
    const report = await inspect();
    expect(report.status).toBe("attention");
    expect(report.findings).toEqual(
      expect.arrayContaining([
        { code: "WORKSPACE_MALFORMED", workspaceId: ID_A },
        { code: "WORKSPACE_MALFORMED", workspaceId: wrongKey },
        { code: "WORKSPACE_QUARANTINED", workspaceId: ID_B },
      ]),
    );
    expect(report.workspaces).toEqual({ total: 3, ok: 0 });
  });

  it("reports an unreadable record without echoing the failure", async () => {
    if (process.platform === "win32") return;
    await seedHealthy();
    fs.chmodSync(path.join(home, "store", "version.json"), 0o644);
    const report = await inspect();
    expect(report.status).toBe("unsafe");
    expect(report.version.posture).toBe("unreadable");
    expect(JSON.stringify(report)).not.toContain(home);
  });

  it("projects only named fields: hostile record contents never reach the report", async () => {
    await seedHealthy();
    writeRaw(
      path.join(home, "workspaces", ID_A, "metadata.json"),
      `{"schemaVersion":1,"generation":1,"data":{"__proto__":{"polluted":"HOSTILE"},"displayName":"HOSTILE","workspaceId":"${ID_A}"}}`,
    );
    const report = await inspect();
    const text = JSON.stringify(report);
    expect(text).not.toContain("HOSTILE");
    expect(text).not.toContain("SECRET-DISPLAY-NAME");
    expect(text).not.toContain("secret-root");
    expect(Object.getPrototypeOf(report)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(Object.keys(report).sort()).toEqual(["findings", "findingsTruncated", "identity", "journal", "status", "version", "workspaces"]);
  });

  it("ignores non-id entries under workspaces and caps the finding list", async () => {
    await seedHealthy();
    writeRaw(path.join(home, "workspaces", "not-an-id", "metadata.json"), "garbage");
    const clean = await inspect();
    expect(clean.workspaces.total).toBe(2);
    for (let i = 0; i < 130; i += 1) {
      const id = `ws_${"a".repeat(25)}${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
      writeRaw(path.join(home, "workspaces", id, "metadata.json"), "garbage");
    }
    const big = await inspect();
    expect(big.findings.length).toBeLessThanOrEqual(100);
    expect(big.findingsTruncated).toBe(true);
    expect(big.status).toBe("attention");
  });
});
