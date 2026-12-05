import * as crypto from "node:crypto";
import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveSocketPath, socketHasActiveListener } from "./daemon-bootstrap.js";

const ROOT_OWNER_FILE = "daemon-owner.json";
const ROOT_OWNER_CLAIM_SUFFIX = ".claim";
const ROOT_OWNER_CLAIM_RECORD_FILE = "claim.json";
const SESSION_OWNER_FILE = ".graft-session-owner.json";
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const ROOT_OWNER_CLAIM_RETRY_MS = 5;
const ROOT_OWNER_CLAIM_TIMEOUT_MS = 5_000;
/**
 * How long a stale-claim tombstone stays in place after the recovery that
 * created it. It must exceed ROOT_OWNER_CLAIM_TIMEOUT_MS: a contender acts on a
 * dead-claim read only before its own acquisition deadline, so once this long
 * has passed no contender can still hold a read of the claim the tombstone
 * fences (see acquireDaemonRootOwnerClaim).
 */
const ROOT_OWNER_CLAIM_TOMBSTONE_GRACE_MS = 60_000;
const GENERATED_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const GENERIC_UNIX_PROCESS_WITNESS_PREFIX = "graft-daemon:";
const GENERIC_UNIX_PROCESS_WITNESS_PATTERN = /^graft-daemon:[0-9a-f]{32}$/u;
const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const SESSION_QUARANTINE_PREFIX = ".graft-removing-";
/** Exactly the names sessionQuarantineName() generates: `.graft-removing-<sessionId>-<uuid>`. */
const SESSION_QUARANTINE_PATTERN = new RegExp(`^${SESSION_QUARANTINE_PREFIX.replaceAll(".", "\\.")}(${UUID_SOURCE})-${UUID_SOURCE}$`, "u");

function sessionQuarantineName(sessionId: string): string {
  return `${SESSION_QUARANTINE_PREFIX}${sessionId}-${crypto.randomUUID()}`;
}

const SESSION_STAGING_PREFIX = ".graft-staging-";
/** Exactly the names sessionStagingName() generates: `.graft-staging-<sessionId>`. */
const SESSION_STAGING_PATTERN = new RegExp(`^${SESSION_STAGING_PREFIX.replaceAll(".", "\\.")}(${UUID_SOURCE})$`, "u");
/** The ownership marker and the temporary files its atomic write leaves behind. */
const SESSION_OWNER_TEMPORARY_PATTERN = new RegExp(`^${SESSION_OWNER_FILE.replaceAll(".", "\\.")}\\.${UUID_SOURCE}\\.tmp$`, "u");

/**
 * The name a session directory is built under before it is published. Its
 * generated name marks it as daemon construction residue, so a staging
 * directory abandoned by a crash is removed by the next scan whether or not
 * its ownership marker was written.
 */
export function sessionStagingName(sessionId: string): string {
  return `${SESSION_STAGING_PREFIX}${sessionId}`;
}

export interface DaemonRootOwnerRecord {
  readonly schemaVersion: 2;
  readonly instanceId: string;
  readonly pid: number;
  readonly processStartIdentity: string;
  readonly socketPath: string;
}

export interface DaemonRootOwnerLiveness {
  socketHasActiveListener(socketPath: string): Promise<boolean>;
  readProcessStartIdentity(pid: number): Promise<string | null>;
}

interface SessionOwnerRecord {
  readonly schemaVersion: 1;
  readonly daemonInstanceId: string;
  readonly sessionId: string;
}

interface DaemonRootOwnerClaimRecord {
  readonly schemaVersion: 1;
  readonly claimId: string;
  readonly pid: number;
  readonly processStartIdentity: string;
}

interface DaemonRootOwnerClaim {
  release(): Promise<void>;
}

export interface DaemonRootOwnership {
  readonly instanceId: string;
  release(): Promise<void>;
}

export interface SessionOrphanRemovalFailure {
  readonly sessionId: string;
  readonly path: string;
  readonly error: unknown;
}

export type SessionOrphanPreservationReason =
  | "UNKNOWN_ENTRY_NAME"
  | "LEGACY_SESSION_UNMARKED"
  | "NOT_DIRECTORY"
  | "SYMBOLIC_LINK"
  | "UNSAFE_OWNERSHIP_MARKER"
  | "UNREADABLE_OWNERSHIP_MARKER"
  | "MALFORMED_OWNERSHIP_MARKER"
  | "QUARANTINE_SYMBOLIC_LINK"
  | "QUARANTINE_NOT_DIRECTORY"
  | "QUARANTINE_UNMARKED"
  | "QUARANTINE_UNSAFE_OWNERSHIP_MARKER"
  | "QUARANTINE_UNREADABLE_OWNERSHIP_MARKER"
  | "QUARANTINE_MALFORMED_OWNERSHIP_MARKER"
  | "STAGING_SYMBOLIC_LINK"
  | "STAGING_NOT_DIRECTORY"
  | "STAGING_UNEXPECTED_CONTENT";

export interface SessionOrphanPreservedEntry {
  readonly entryName: string;
  readonly path: string;
  readonly reason: SessionOrphanPreservationReason;
}

export interface SessionOrphanRemovalResult {
  readonly removed: number;
  readonly failures: readonly SessionOrphanRemovalFailure[];
  readonly preservedEntries: readonly SessionOrphanPreservedEntry[];
}

export type LegacyUnmarkedSessionPolicy = "remove" | "preserve";

export interface DaemonSessionDirectoryIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

export interface DaemonSessionsRootAuthority {
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
  assertCurrent(): Promise<void>;
  close(): Promise<void>;
}

export interface DaemonSessionStorage {
  captureSessionDirectoryIdentity(
    sessionDir: string,
  ): Promise<DaemonSessionDirectoryIdentity>;
  writeSessionOwnershipMarker(
    sessionDir: string,
    daemonInstanceId: string,
    sessionId: string,
  ): Promise<void>;
  publishStagedSessionDirectory(
    stagingDir: string,
    sessionDir: string,
    expectedIdentity: DaemonSessionDirectoryIdentity,
    sessionsRootAuthority: DaemonSessionsRootAuthority,
  ): Promise<void>;
  removeSessionStagingDirectory(
    stagingDir: string,
    sessionsRootAuthority: DaemonSessionsRootAuthority,
  ): Promise<void>;
  removeSessionDirectory(
    sessionDir: string,
    expectedIdentity: DaemonSessionDirectoryIdentity,
    sessionsRootAuthority: DaemonSessionsRootAuthority,
  ): Promise<boolean>;
  removeSessionOrphanDirectories(
    sessionsRoot: string,
    liveSessionIds: ReadonlySet<string>,
    legacyUnmarkedPolicy: LegacyUnmarkedSessionPolicy,
    sessionsRootAuthority: DaemonSessionsRootAuthority,
  ): Promise<SessionOrphanRemovalResult>;
}

export class DaemonRootOwnershipError extends Error {
  readonly code = "DAEMON_ROOT_ALREADY_OWNED";

  constructor(instanceId: string) {
    super(`Graft daemon root is already owned by ${instanceId}`);
    this.name = "DaemonRootOwnershipError";
  }
}

export class DaemonLegacyEndpointActiveError extends Error {
  readonly code = "DAEMON_LEGACY_ENDPOINT_ACTIVE";

  constructor(socketPath: string) {
    super(`A pre-ownership Graft daemon is already listening on ${socketPath}`);
    this.name = "DaemonLegacyEndpointActiveError";
  }
}

export class UnsafeDaemonSessionsRootError extends Error {
  readonly code = "UNSAFE_DAEMON_SESSIONS_ROOT";

  constructor(sessionsRoot: string) {
    super(`Refusing unsafe daemon sessions root: ${sessionsRoot}`);
    this.name = "UnsafeDaemonSessionsRootError";
  }
}

export class UnsafeDaemonSessionDirectoryError extends Error {
  readonly code = "UNSAFE_DAEMON_SESSION_DIRECTORY";

  constructor(sessionDir: string) {
    super(`Refusing unsafe daemon session directory: ${sessionDir}`);
    this.name = "UnsafeDaemonSessionDirectoryError";
  }
}

/**
 * The guarded quarantine walk found an entry that is no longer the one it
 * enumerated: a different inode, a changed type, or content added after
 * enumeration. The walk stops at that entry and leaves everything not yet
 * removed, including the ownership marker, inside the quarantine.
 */
export class DaemonQuarantineEntryChangedError extends Error {
  readonly code = "DAEMON_QUARANTINE_ENTRY_CHANGED";
  readonly entryPath: string;

  constructor(entryPath: string) {
    super(`Refusing to remove a daemon quarantine entry that changed after enumeration: ${entryPath}`);
    this.name = "DaemonQuarantineEntryChangedError";
    this.entryPath = entryPath;
  }
}

export class DaemonRootOwnerClaimTimeoutError extends Error {
  readonly code = "DAEMON_ROOT_OWNER_CLAIM_TIMEOUT";

  constructor(ownerPath: string) {
    super(`Timed out waiting to claim daemon root owner path: ${ownerPath}`);
    this.name = "DaemonRootOwnerClaimTimeoutError";
  }
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}

interface PinnedDaemonSessionsRoot {
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
  readonly handle: fs.FileHandle | null;
}

/*
 * The identity matchers below compare device and inode as bigint. A number
 * cannot hold every inode losslessly, so a comparison narrowed through Number()
 * could treat two different directories above 2^53 as the same one. They are
 * exported so that invariant is tested directly.
 */
export function daemonSessionsRootIdentityMatches(
  root: Pick<PinnedDaemonSessionsRoot, "device" | "inode">,
  stat: BigIntStats,
): boolean {
  return stat.isDirectory()
    && !stat.isSymbolicLink()
    && stat.dev === root.device
    && stat.ino === root.inode;
}

export function daemonSessionDirectoryIdentityMatches(
  expected: DaemonSessionDirectoryIdentity,
  stat: BigIntStats,
): boolean {
  return stat.isDirectory()
    && !stat.isSymbolicLink()
    && stat.dev === expected.device
    && stat.ino === expected.inode;
}

function assertPinnedRootMatchesAuthority(
  root: PinnedDaemonSessionsRoot,
  authority: DaemonSessionsRootAuthority,
): void {
  if (
    root.path !== authority.path
    || root.device !== authority.device
    || root.inode !== authority.inode
  ) {
    throw new UnsafeDaemonSessionsRootError(root.path);
  }
}

async function assertPinnedDaemonSessionsRoot(root: PinnedDaemonSessionsRoot): Promise<void> {
  const current = await fs.lstat(root.path, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (current === null || !daemonSessionsRootIdentityMatches(root, current)) {
    throw new UnsafeDaemonSessionsRootError(root.path);
  }
}

async function pinDaemonSessionsRoot(sessionsRoot: string): Promise<PinnedDaemonSessionsRoot> {
  const initial = await fs.lstat(sessionsRoot, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (initial === null || !initial.isDirectory() || initial.isSymbolicLink()) {
    throw new UnsafeDaemonSessionsRootError(sessionsRoot);
  }

  let handle: fs.FileHandle | null = null;
  try {
    if (process.platform !== "win32") {
      try {
        handle = await fs.open(sessionsRoot, "r");
      } catch (error: unknown) {
        if (["ELOOP", "ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) {
          throw new UnsafeDaemonSessionsRootError(sessionsRoot);
        }
        throw error;
      }
    }
    const anchored = handle === null ? initial : await handle.stat({ bigint: true });
    const root: PinnedDaemonSessionsRoot = {
      path: sessionsRoot,
      device: anchored.dev,
      inode: anchored.ino,
      handle,
    };
    if (
      anchored.dev !== initial.dev
      || anchored.ino !== initial.ino
      || !anchored.isDirectory()
    ) {
      throw new UnsafeDaemonSessionsRootError(sessionsRoot);
    }
    if (handle !== null) {
      await handle.chmod(PRIVATE_DIRECTORY_MODE);
    }
    await assertPinnedDaemonSessionsRoot(root);
    return root;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    throw error;
  }
}

export async function retainDaemonSessionsRoot(
  sessionsRoot: string,
): Promise<DaemonSessionsRootAuthority> {
  const root = await pinDaemonSessionsRoot(sessionsRoot);
  let closed = false;
  return Object.freeze({
    path: root.path,
    device: root.device,
    inode: root.inode,
    async assertCurrent(): Promise<void> {
      if (closed) throw new UnsafeDaemonSessionsRootError(root.path);
      await assertPinnedDaemonSessionsRoot(root);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await root.handle?.close();
    },
  });
}

export async function ensureDaemonSessionsRoot(sessionsRoot: string): Promise<void> {
  try {
    await fs.mkdir(sessionsRoot, { mode: PRIVATE_DIRECTORY_MODE });
  } catch (error: unknown) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  const root = await pinDaemonSessionsRoot(sessionsRoot);
  try {
    await assertPinnedDaemonSessionsRoot(root);
  } finally {
    await root.handle?.close();
  }
}

function isDaemonRootOwnerRecord(value: unknown): value is DaemonRootOwnerRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DaemonRootOwnerRecord>;
  return candidate.schemaVersion === 2
    && typeof candidate.instanceId === "string"
    && GENERATED_UUID_PATTERN.test(candidate.instanceId)
    && Number.isSafeInteger(candidate.pid)
    && (candidate.pid ?? 0) > 0
    && typeof candidate.processStartIdentity === "string"
    && candidate.processStartIdentity.length > 0
    && typeof candidate.socketPath === "string"
    && candidate.socketPath.length > 0;
}

function isDaemonRootOwnerClaimRecord(value: unknown): value is DaemonRootOwnerClaimRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DaemonRootOwnerClaimRecord>;
  return candidate.schemaVersion === 1
    && typeof candidate.claimId === "string"
    && GENERATED_UUID_PATTERN.test(candidate.claimId)
    && Number.isSafeInteger(candidate.pid)
    && (candidate.pid ?? 0) > 0
    && typeof candidate.processStartIdentity === "string"
    && candidate.processStartIdentity.length > 0;
}

function isSessionOwnerRecord(value: unknown, sessionId: string): value is SessionOwnerRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SessionOwnerRecord>;
  return candidate.schemaVersion === 1
    && typeof candidate.daemonInstanceId === "string"
    && GENERATED_UUID_PATTERN.test(candidate.daemonInstanceId)
    && candidate.sessionId === sessionId;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return errorCode(error) !== "ESRCH";
  }
}

function execFileText(command: string, args: readonly string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(command, args, {
      encoding: "utf-8",
      env: { ...process.env, COLUMNS: "4096", LANG: "C", LC_ALL: "C" },
      timeout: 1_000,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        reject(new Error(`Failed to execute ${command}`, { cause: error }));
        return;
      }
      resolve(stdout);
    });
  });
}

async function readLinuxProcessStartIdentity(pid: number): Promise<string> {
  const [statSource, bootIdSource] = await Promise.all([
    fs.readFile(`/proc/${String(pid)}/stat`, "utf-8"),
    fs.readFile("/proc/sys/kernel/random/boot_id", "utf-8"),
  ]);
  const commandEnd = statSource.lastIndexOf(")");
  if (commandEnd < 0) {
    throw new Error(`Malformed Linux process stat for pid ${String(pid)}`);
  }
  const fieldsAfterCommand = statSource.slice(commandEnd + 1).trim().split(/\s+/u);
  const startTicks = fieldsAfterCommand[19];
  const bootId = bootIdSource.trim();
  if (startTicks === undefined || !/^\d+$/u.test(startTicks) || bootId.length === 0) {
    throw new Error(`Incomplete Linux process identity for pid ${String(pid)}`);
  }
  return `linux:${bootId}:${startTicks}`;
}

function ensureGenericUnixProcessWitness(pid: number): void {
  if (
    pid !== process.pid
    || GENERIC_UNIX_PROCESS_WITNESS_PATTERN.test(process.title)
  ) {
    return;
  }
  process.title = `${GENERIC_UNIX_PROCESS_WITNESS_PREFIX}${crypto.randomBytes(16).toString("hex")}`;
  if (!GENERIC_UNIX_PROCESS_WITNESS_PATTERN.test(process.title)) {
    throw new Error("Unable to install generic-Unix process identity witness");
  }
}

async function readGenericUnixProcessStartIdentity(pid: number): Promise<string | null> {
  ensureGenericUnixProcessWitness(pid);
  const snapshot = (await execFileText("ps", [
    "-o",
    "lstart=",
    "-o",
    "command=",
    "-p",
    String(pid),
  ]));
  return deriveGenericUnixProcessStartIdentity(process.platform, snapshot);
}

export function deriveGenericUnixProcessStartIdentity(
  platform: string,
  snapshot: string,
): string | null {
  const normalizedSnapshot = snapshot.trim().replace(/\s+/gu, " ");
  if (normalizedSnapshot.length === 0) return null;
  const digest = crypto.createHash("sha256")
    .update(normalizedSnapshot, "utf-8")
    .digest("hex");
  return `${platform}:sha256:${digest}`;
}

export async function readProcessStartIdentity(pid: number): Promise<string | null> {
  if (!processIsAlive(pid)) return null;
  try {
    if (process.platform === "linux") {
      return await readLinuxProcessStartIdentity(pid);
    }
    if (process.platform === "win32") {
      const ticks = (await execFileText("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${String(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
      ])).trim();
      if (!/^\d+$/u.test(ticks)) {
        throw new Error(`Incomplete Windows process identity for pid ${String(pid)}`);
      }
      return `win32:${ticks}`;
    }
    return await readGenericUnixProcessStartIdentity(pid);
  } catch (error) {
    if (!processIsAlive(pid)) return null;
    throw new Error(`Unable to read process start identity for pid ${String(pid)}`, { cause: error });
  }
}

const nodeDaemonRootOwnerLiveness: DaemonRootOwnerLiveness = {
  socketHasActiveListener,
  readProcessStartIdentity,
};

export async function daemonRootOwnerIsLive(
  owner: DaemonRootOwnerRecord,
  liveness: DaemonRootOwnerLiveness = nodeDaemonRootOwnerLiveness,
): Promise<boolean> {
  if (await liveness.socketHasActiveListener(owner.socketPath)) return true;
  return await liveness.readProcessStartIdentity(owner.pid) === owner.processStartIdentity;
}

async function readRootOwner(ownerPath: string): Promise<DaemonRootOwnerRecord | null> {
  const stat = await fs.lstat(ownerPath).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (stat === null) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Refusing unsafe daemon root owner path: ${ownerPath}`);
  }
  const parsed = JSON.parse(await fs.readFile(ownerPath, "utf-8")) as unknown;
  if (!isDaemonRootOwnerRecord(parsed)) {
    throw new Error(`Refusing malformed daemon root owner record: ${ownerPath}`);
  }
  return parsed;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function readRootOwnerClaim(claimPath: string): Promise<DaemonRootOwnerClaimRecord | null> {
  const claimStat = await lstatIfPresent(claimPath);
  if (claimStat === null) return null;
  if (!claimStat.isDirectory() || claimStat.isSymbolicLink()) {
    throw new Error(`Refusing unsafe daemon root owner claim path: ${claimPath}`);
  }

  // A contender can release or quarantine (rename) the claim directory between
  // any two path-based calls below. A record that is missing because the claim
  // path vanished means the claim is absent; a record missing from a directory
  // that persists is an incomplete claim and still fails closed.
  const recordPath = path.join(claimPath, ROOT_OWNER_CLAIM_RECORD_FILE);
  let source: string | null = null;
  const recordStat = await lstatIfPresent(recordPath);
  if (recordStat !== null) {
    if (!recordStat.isFile() || recordStat.isSymbolicLink()) {
      throw new Error(`Refusing unsafe daemon root owner claim record: ${recordPath}`);
    }
    source = await fs.readFile(recordPath, "utf-8").catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
  }
  if (source === null) {
    if (await lstatIfPresent(claimPath) === null) return null;
    throw new Error(`Refusing incomplete daemon root owner claim: ${claimPath}`);
  }
  const parsed = JSON.parse(source) as unknown;
  if (!isDaemonRootOwnerClaimRecord(parsed)) {
    throw new Error(`Refusing malformed daemon root owner claim: ${recordPath}`);
  }
  return parsed;
}

function rootOwnerClaimRecordsEqual(
  left: DaemonRootOwnerClaimRecord,
  right: DaemonRootOwnerClaimRecord,
): boolean {
  return left.claimId === right.claimId
    && left.pid === right.pid
    && left.processStartIdentity === right.processStartIdentity;
}

async function publishDaemonRootOwnerClaim(
  claimPath: string,
  record: DaemonRootOwnerClaimRecord,
): Promise<boolean> {
  const candidatePath = `${claimPath}.candidate-${record.claimId}`;
  let candidateCreated = false;
  try {
    await fs.mkdir(candidatePath, { mode: PRIVATE_DIRECTORY_MODE });
    candidateCreated = true;
    const recordPath = path.join(candidatePath, ROOT_OWNER_CLAIM_RECORD_FILE);
    const candidate = await fs.open(recordPath, "wx", PRIVATE_FILE_MODE);
    try {
      await candidate.writeFile(`${JSON.stringify(record)}\n`, { encoding: "utf-8" });
      await candidate.sync();
    } finally {
      await candidate.close();
    }

    try {
      await fs.rename(candidatePath, claimPath);
    } catch (error: unknown) {
      const incumbent = await fs.lstat(claimPath).catch((statError: unknown) => {
        if (errorCode(statError) === "ENOENT") return null;
        throw statError;
      });
      if (incumbent !== null) return false;
      throw error;
    }
    candidateCreated = false;
    return true;
  } finally {
    if (candidateCreated) {
      await fs.rm(candidatePath, { recursive: true, force: true });
    }
  }
}

async function releaseDaemonRootOwnerClaim(
  claimPath: string,
  releasedPath: string,
  expected: DaemonRootOwnerClaimRecord,
): Promise<void> {
  const current = await readRootOwnerClaim(claimPath);
  if (current !== null) {
    if (!rootOwnerClaimRecordsEqual(current, expected)) {
      throw new Error(`Refusing to release daemon root owner claim held by ${current.claimId}`);
    }
    await fs.rename(claimPath, releasedPath);
  } else {
    const released = await readRootOwnerClaim(releasedPath);
    if (released === null) {
      throw new Error(`Daemon root owner claim disappeared before release: ${claimPath}`);
    }
    if (!rootOwnerClaimRecordsEqual(released, expected)) {
      throw new Error(`Refusing to clean released daemon root owner claim held by ${released.claimId}`);
    }
  }
  await fs.rm(releasedPath, { recursive: true, force: true });
}

/**
 * Removes a claim-residue directory only when it is a real directory holding
 * nothing but a regular claim record. Anything else is left in place.
 */
async function removeClaimResidueDirectory(residuePath: string): Promise<void> {
  const entries = await fs.readdir(residuePath, { withFileTypes: true });
  if (entries.length > 1 || entries.some((entry) => entry.name !== ROOT_OWNER_CLAIM_RECORD_FILE)) return;
  const recordPath = path.join(residuePath, ROOT_OWNER_CLAIM_RECORD_FILE);
  const record = await fs.lstat(recordPath).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (record !== null) {
    if (!record.isFile() || record.isSymbolicLink()) return;
    await fs.unlink(recordPath);
  }
  await fs.rmdir(residuePath);
}

/**
 * Collects claim residue left by earlier recoveries and crashed releases. It
 * runs while this process holds the claim, so no other claimer is publishing,
 * releasing, or recovering. It considers only exact generated names beside the
 * claim path, uses lstat, and never follows a link:
 *
 * - `<claim>.stale-<claimId>` tombstones are removed once older than
 *   ROOT_OWNER_CLAIM_TOMBSTONE_GRACE_MS, measured from the recovery that
 *   stamped them. A younger tombstone is still an ABA fence and stays.
 * - `<claim>.released-<claimId>-<uuid>` directories are removed when their
 *   record names that claim ID and its holder process is no longer the one
 *   recorded. A live holder may still be finishing its own release.
 *
 * Collection is best-effort: a failure leaves the residue for a later claim
 * and never blocks acquisition.
 */
async function collectRootOwnerClaimResidue(
  claimPath: string,
  liveness: DaemonRootOwnerLiveness,
): Promise<void> {
  const claimName = path.basename(claimPath);
  const escapedClaimName = claimName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const stalePattern = new RegExp(`^${escapedClaimName}\\.stale-(${UUID_SOURCE})$`, "u");
  const releasedPattern = new RegExp(`^${escapedClaimName}\\.released-(${UUID_SOURCE})-${UUID_SOURCE}$`, "u");
  let names: string[];
  try {
    names = (await fs.readdir(path.dirname(claimPath), { withFileTypes: true })).map((entry) => entry.name);
  } catch {
    return;
  }
  for (const name of names) {
    const residuePath = path.join(path.dirname(claimPath), name);
    try {
      const stale = stalePattern.exec(name);
      const released = stale === null ? releasedPattern.exec(name) : null;
      if (stale === null && released === null) continue;
      const stat = await fs.lstat(residuePath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (stale !== null) {
        if (Date.now() - stat.mtimeMs < ROOT_OWNER_CLAIM_TOMBSTONE_GRACE_MS) continue;
      } else {
        const record = await readRootOwnerClaim(residuePath);
        if (record === null || record.claimId !== released?.[1]) continue;
        if (await liveness.readProcessStartIdentity(record.pid) === record.processStartIdentity) continue;
      }
      await removeClaimResidueDirectory(residuePath);
    } catch {
      continue;
    }
  }
}

async function acquireDaemonRootOwnerClaim(
  ownerPath: string,
  processStartIdentity: string,
  liveness: DaemonRootOwnerLiveness,
): Promise<DaemonRootOwnerClaim> {
  const claimPath = `${ownerPath}${ROOT_OWNER_CLAIM_SUFFIX}`;
  const record: DaemonRootOwnerClaimRecord = {
    schemaVersion: 1,
    claimId: crypto.randomUUID(),
    pid: process.pid,
    processStartIdentity,
  };
  const deadline = performance.now() + ROOT_OWNER_CLAIM_TIMEOUT_MS;
  let firstAttempt = true;

  for (;;) {
    if (!firstAttempt) {
      if (performance.now() >= deadline) {
        throw new DaemonRootOwnerClaimTimeoutError(ownerPath);
      }
      await delay(ROOT_OWNER_CLAIM_RETRY_MS);
    }
    firstAttempt = false;
    if (performance.now() >= deadline) {
      throw new DaemonRootOwnerClaimTimeoutError(ownerPath);
    }
    if (await publishDaemonRootOwnerClaim(claimPath, record)) {
      await collectRootOwnerClaimResidue(claimPath, liveness);
      let released = false;
      let releasedPath: string | null = null;
      return {
        async release(): Promise<void> {
          if (released) return;
          releasedPath ??= `${claimPath}.released-${record.claimId}-${crypto.randomUUID()}`;
          await releaseDaemonRootOwnerClaim(claimPath, releasedPath, record);
          released = true;
        },
      };
    }

    const current = await readRootOwnerClaim(claimPath);
    if (current === null) continue;
    const currentProcessIdentity = await liveness.readProcessStartIdentity(current.pid);
    if (currentProcessIdentity === current.processStartIdentity) {
      continue;
    }

    // The tombstone name is deterministic per dead claim: a delayed contender
    // holding the same dead-claim read cannot rename a newer claim over it
    // while it exists. That read is acted on only before this deadline, which
    // is what bounds how long a tombstone must survive (see
    // ROOT_OWNER_CLAIM_TOMBSTONE_GRACE_MS and collectRootOwnerClaimResidue).
    if (performance.now() >= deadline) {
      throw new DaemonRootOwnerClaimTimeoutError(ownerPath);
    }
    const stalePath = `${claimPath}.stale-${current.claimId}`;
    // Stamp the recovery time before the rename, so the tombstone carries it
    // from the moment it exists; the grace period is measured from it. A crash
    // or failure after the rename cannot leave the dead claim's older time on
    // the tombstone and let it be collected at once.
    const recoveredAt = new Date(Date.now());
    try {
      await fs.utimes(claimPath, recoveredAt, recoveredAt);
    } catch (error: unknown) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    try {
      await fs.rename(claimPath, stalePath);
    } catch (error: unknown) {
      if (errorCode(error) === "ENOENT") continue;
      const tombstone = await fs.lstat(stalePath).catch((statError: unknown) => {
        if (errorCode(statError) === "ENOENT") return null;
        throw statError;
      });
      if (tombstone !== null) continue;
      throw error;
    }
  }
}

async function withDaemonRootOwnerClaim<T>(
  ownerPath: string,
  processStartIdentity: string,
  liveness: DaemonRootOwnerLiveness,
  operation: () => Promise<T>,
  rollbackAfterReleaseFailure?: (result: T) => Promise<void>,
): Promise<T> {
  const claim = await acquireDaemonRootOwnerClaim(ownerPath, processStartIdentity, liveness);
  let operationResult: T | undefined;
  let operationError: Error | undefined;
  try {
    operationResult = await operation();
  } catch (error) {
    operationError = asError(error);
  }

  let releaseError: Error | undefined;
  try {
    await claim.release();
  } catch (error) {
    releaseError = asError(error);
  }

  if (
    operationError === undefined
    && releaseError !== undefined
    && rollbackAfterReleaseFailure !== undefined
  ) {
    const recoveryErrors: Error[] = [];
    try {
      await rollbackAfterReleaseFailure(operationResult as T);
    } catch (error) {
      recoveryErrors.push(asError(error));
    }
    try {
      await claim.release();
    } catch (error) {
      recoveryErrors.push(asError(error));
    }
    if (recoveryErrors.length > 0) {
      throw new AggregateError(
        [releaseError, ...recoveryErrors],
        "Daemon root owner claim release failed and operation rollback was incomplete",
        { cause: releaseError },
      );
    }
  }

  if (operationError !== undefined && releaseError !== undefined) {
    throw new AggregateError(
      [operationError, releaseError],
      "Daemon root owner operation and claim release both failed",
      { cause: operationError },
    );
  }
  if (operationError !== undefined) throw operationError;
  if (releaseError !== undefined) throw releaseError;
  return operationResult as T;
}

function rootOwnerRecordsEqual(
  left: DaemonRootOwnerRecord,
  right: DaemonRootOwnerRecord,
): boolean {
  return left.instanceId === right.instanceId
    && left.pid === right.pid
    && left.processStartIdentity === right.processStartIdentity
    && left.socketPath === right.socketPath;
}

async function restoreQuarantinedRootOwner(
  ownerPath: string,
  quarantinedPath: string,
): Promise<void> {
  await fs.link(quarantinedPath, ownerPath);
  await fs.unlink(quarantinedPath);
}

async function quarantineDaemonRootOwnerWhileClaimed(
  ownerPath: string,
  expected: DaemonRootOwnerRecord,
  disposition: "released" | "stale",
): Promise<string | null> {
  const quarantinedPath = `${ownerPath}.${disposition}-${crypto.randomUUID()}`;
  try {
    await fs.rename(ownerPath, quarantinedPath);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }

  let displaced: DaemonRootOwnerRecord;
  try {
    const inspected = await readRootOwner(quarantinedPath);
    if (inspected === null) {
      throw new Error(`Quarantined daemon root owner disappeared: ${quarantinedPath}`);
    }
    displaced = inspected;
  } catch (inspectionError) {
    try {
      await restoreQuarantinedRootOwner(ownerPath, quarantinedPath);
    } catch (restoreError) {
      throw new AggregateError(
        [inspectionError, restoreError],
        "Failed to inspect or restore a quarantined daemon root owner",
        { cause: restoreError },
      );
    }
    throw inspectionError;
  }

  if (!rootOwnerRecordsEqual(displaced, expected)) {
    const ownershipError = new DaemonRootOwnershipError(displaced.instanceId);
    try {
      await restoreQuarantinedRootOwner(ownerPath, quarantinedPath);
    } catch (restoreError) {
      throw new AggregateError(
        [ownershipError, restoreError],
        "A newer daemon root owner was displaced and could not be restored",
        { cause: restoreError },
      );
    }
    throw ownershipError;
  }

  return quarantinedPath;
}

export async function quarantineDaemonRootOwner(
  ownerPath: string,
  expected: DaemonRootOwnerRecord,
  disposition: "released" | "stale",
): Promise<string | null> {
  const processStartIdentity = await nodeDaemonRootOwnerLiveness.readProcessStartIdentity(process.pid);
  if (processStartIdentity === null) {
    throw new Error(`Unable to establish daemon process identity for pid ${String(process.pid)}`);
  }
  return withDaemonRootOwnerClaim(
    ownerPath,
    processStartIdentity,
    nodeDaemonRootOwnerLiveness,
    () => quarantineDaemonRootOwnerWhileClaimed(ownerPath, expected, disposition),
  );
}

async function publishDaemonRootOwnerWhileClaimed(
  ownerPath: string,
  record: DaemonRootOwnerRecord,
): Promise<boolean> {
  const candidatePath = `${ownerPath}.candidate-${record.instanceId}-${crypto.randomUUID()}`;
  let published = false;
  try {
    const candidate = await fs.open(candidatePath, "wx", PRIVATE_FILE_MODE);
    try {
      await candidate.writeFile(`${JSON.stringify(record)}\n`, { encoding: "utf-8" });
      await candidate.sync();
    } finally {
      await candidate.close();
    }

    try {
      await fs.link(candidatePath, ownerPath);
    } catch (error: unknown) {
      if (errorCode(error) !== "EEXIST") throw error;
      await fs.unlink(candidatePath);
      return false;
    }
    published = true;
    await fs.unlink(candidatePath);
    return true;
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    if (published) {
      try {
        const releasedPath = await quarantineDaemonRootOwnerWhileClaimed(ownerPath, record, "released");
        if (releasedPath === null) {
          throw new Error("Published daemon root owner disappeared during rollback", { cause: error });
        }
        await fs.unlink(releasedPath);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    try {
      await fs.unlink(candidatePath);
    } catch (cleanupError: unknown) {
      if (errorCode(cleanupError) !== "ENOENT") rollbackErrors.push(cleanupError);
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        "Daemon root owner publication and rollback both failed",
        { cause: error },
      );
    }
    throw error;
  }
}

export async function publishDaemonRootOwner(
  ownerPath: string,
  record: DaemonRootOwnerRecord,
): Promise<boolean> {
  const processStartIdentity = await nodeDaemonRootOwnerLiveness.readProcessStartIdentity(process.pid);
  if (processStartIdentity === null) {
    throw new Error(`Unable to establish daemon process identity for pid ${String(process.pid)}`);
  }
  return withDaemonRootOwnerClaim(
    ownerPath,
    processStartIdentity,
    nodeDaemonRootOwnerLiveness,
    () => publishDaemonRootOwnerWhileClaimed(ownerPath, record),
  );
}

export async function acquireDaemonRootOwnership(input: {
  readonly graftDir: string;
  readonly socketPath: string;
}, liveness: DaemonRootOwnerLiveness = nodeDaemonRootOwnerLiveness): Promise<DaemonRootOwnership> {
  const graftDir = path.resolve(input.graftDir);
  const socketPath = resolveSocketPath(input.socketPath, graftDir);
  const legacySocketPath = resolveSocketPath(undefined, graftDir);
  if (socketPath !== legacySocketPath && await liveness.socketHasActiveListener(legacySocketPath)) {
    throw new DaemonLegacyEndpointActiveError(legacySocketPath);
  }

  const ownerPath = path.join(graftDir, ROOT_OWNER_FILE);
  const instanceId = crypto.randomUUID();
  const processStartIdentity = await liveness.readProcessStartIdentity(process.pid);
  if (processStartIdentity === null) {
    throw new Error(`Unable to establish daemon process identity for pid ${String(process.pid)}`);
  }
  const record: DaemonRootOwnerRecord = {
    schemaVersion: 2,
    instanceId,
    pid: process.pid,
    processStartIdentity,
    socketPath,
  };

  await withDaemonRootOwnerClaim(
    ownerPath,
    processStartIdentity,
    liveness,
    async () => {
      for (;;) {
        if (await publishDaemonRootOwnerWhileClaimed(ownerPath, record)) break;

        const current = await readRootOwner(ownerPath);
        if (current === null) continue;
        if (await daemonRootOwnerIsLive(current, liveness)) {
          throw new DaemonRootOwnershipError(current.instanceId);
        }

        const stalePath = await quarantineDaemonRootOwnerWhileClaimed(ownerPath, current, "stale");
        if (stalePath === null) continue;
        await fs.unlink(stalePath);
      }
    },
    async () => {
      const releasedPath = await quarantineDaemonRootOwnerWhileClaimed(
        ownerPath,
        record,
        "released",
      );
      if (releasedPath !== null) {
        await fs.unlink(releasedPath);
      }
    },
  );

  let released = false;
  return {
    instanceId,
    async release(): Promise<void> {
      if (released) return;
      await withDaemonRootOwnerClaim(ownerPath, processStartIdentity, liveness, async () => {
        const current = await readRootOwner(ownerPath);
        if (current === null) {
          released = true;
          return;
        }
        if (current.instanceId !== instanceId) {
          throw new Error(`Refusing to release daemon root owned by ${current.instanceId}`);
        }
        const releasedPath = await quarantineDaemonRootOwnerWhileClaimed(ownerPath, current, "released");
        if (releasedPath === null) {
          released = true;
          return;
        }
        await fs.unlink(releasedPath);
      });
      released = true;
    },
  };
}

export async function writeSessionOwnershipMarker(
  sessionDir: string,
  daemonInstanceId: string,
  sessionId: string,
): Promise<void> {
  const markerPath = path.join(sessionDir, SESSION_OWNER_FILE);
  const temporaryPath = `${markerPath}.${crypto.randomUUID()}.tmp`;
  const record: SessionOwnerRecord = {
    schemaVersion: 1,
    daemonInstanceId,
    sessionId,
  };
  try {
    const temporary = await fs.open(temporaryPath, "wx", PRIVATE_FILE_MODE);
    try {
      await temporary.writeFile(`${JSON.stringify(record)}\n`, { encoding: "utf-8" });
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    await fs.rename(temporaryPath, markerPath);
    // Make the marker's directory entry durable before the caller publishes
    // the directory under its canonical name.
    if (process.platform !== "win32") {
      const directory = await fs.open(sessionDir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } catch (error) {
    await fs.unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export async function captureSessionDirectoryIdentity(
  sessionDir: string,
): Promise<DaemonSessionDirectoryIdentity> {
  const stat = await fs.lstat(sessionDir, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw new UnsafeDaemonSessionDirectoryError(sessionDir);
  }
  return { device: stat.dev, inode: stat.ino };
}

/**
 * Publishes a staged session directory under its canonical UUID name by rename,
 * after its ownership marker is durable. It refuses when the staged directory
 * is not the one construction captured, when the canonical name is taken at
 * the check before the rename, or when the canonical name does not hold the
 * captured directory after the rename.
 *
 * The taken-name check and the rename are separate calls. Node exposes no
 * rename that refuses an existing target (RENAME_NOREPLACE), and POSIX rename
 * replaces an empty directory at the target. So an empty directory created at
 * the canonical name between the check and the rename is replaced; a non-empty
 * one makes the rename fail. Creating one needs a same-user process that acts
 * inside the private 0700 sessions root and names the fresh random UUID within
 * that window, and such a process can already delete this user's files.
 */
export async function publishStagedSessionDirectory(
  stagingDir: string,
  sessionDir: string,
  expectedIdentity: DaemonSessionDirectoryIdentity,
  sessionsRootAuthority: DaemonSessionsRootAuthority,
): Promise<void> {
  await sessionsRootAuthority.assertCurrent();
  const staged = await lstatIfPresent(stagingDir);
  if (staged === null || !daemonSessionDirectoryIdentityMatches(expectedIdentity, staged)) {
    throw new UnsafeDaemonSessionDirectoryError(stagingDir);
  }
  if (await lstatIfPresent(sessionDir) !== null) {
    throw new UnsafeDaemonSessionDirectoryError(sessionDir);
  }
  await fs.rename(stagingDir, sessionDir);
  await sessionsRootAuthority.assertCurrent();
  const published = await lstatIfPresent(sessionDir);
  if (published === null || !daemonSessionDirectoryIdentityMatches(expectedIdentity, published)) {
    throw new UnsafeDaemonSessionDirectoryError(sessionDir);
  }
}

/**
 * Removes a staging directory that was never published: construction rolling
 * back, or residue a crash left. Only a real directory holding nothing but the
 * ownership marker and its temporary files is removed, through the guarded
 * walk; anything else is preserved with a staging reason.
 */
async function removeAbandonedSessionStaging(
  root: PinnedDaemonSessionsRoot,
  stagingDir: string,
): Promise<StrandedQuarantineOutcome> {
  const stat = await lstatIfPresent(stagingDir);
  await assertPinnedDaemonSessionsRoot(root);
  if (stat === null) return { status: "missing" };
  if (stat.isSymbolicLink()) return { status: "preserved", reason: "STAGING_SYMBOLIC_LINK" };
  if (!stat.isDirectory()) return { status: "preserved", reason: "STAGING_NOT_DIRECTORY" };
  const entries = await fs.readdir(stagingDir, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile()
    || (entry.name !== SESSION_OWNER_FILE && !SESSION_OWNER_TEMPORARY_PATTERN.test(entry.name)))) {
    return { status: "preserved", reason: "STAGING_UNEXPECTED_CONTENT" };
  }
  await removeQuarantinedSessionTree(
    stagingDir,
    { device: stat.dev, inode: stat.ino },
    () => assertPinnedDaemonSessionsRoot(root),
  );
  return { status: "removed" };
}

/** Rolls back an unpublished staging directory; a missing one is already gone. */
export async function removeSessionStagingDirectory(
  stagingDir: string,
  sessionsRootAuthority: DaemonSessionsRootAuthority,
): Promise<void> {
  const root = await pinDaemonSessionsRoot(path.dirname(path.resolve(stagingDir)));
  try {
    assertPinnedRootMatchesAuthority(root, sessionsRootAuthority);
    const outcome = await removeAbandonedSessionStaging(root, stagingDir);
    if (outcome.status === "preserved") throw new UnsafeDaemonSessionDirectoryError(stagingDir);
  } finally {
    await root.handle?.close();
  }
}

/*
 * Quarantine deletion threat model.
 *
 * Node exposes no delete-by-inode and no directory-relative (unlinkat/openat)
 * API, so every deletion names a path that the kernel resolves again when the
 * call runs. The guarded walk narrows the gap between an identity check and
 * the deletion that follows it; it cannot close it. Using the remaining window
 * requires a process running as the same user that acts inside the private
 * (0700) sessions root between the last identity check and a given unlink or
 * rmdir. Such a process can already delete this user's files directly, so the
 * window gives it no capability it lacks. What the walk guarantees is that the
 * daemon itself never removes an entry that changed after it was enumerated:
 * before each removal it re-checks the pinned sessions root, every ancestor
 * inside the quarantine, and the entry by lstat device/inode and type; it never
 * follows a symbolic link (a link is unlinked, its target untouched); it
 * removes directories bottom-up with rmdir after their contents; and it stops
 * at the first mismatch, leaving everything not yet removed in the quarantine.
 * The session ownership marker is removed last, so a quarantine left behind by
 * a refusal or a crash still carries it.
 */
interface GuardedQuarantineEntry {
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
  readonly directory: boolean;
}

export function guardedEntryMatches(
  expected: Pick<GuardedQuarantineEntry, "device" | "inode" | "directory">,
  stat: BigIntStats,
): boolean {
  const directory = stat.isDirectory() && !stat.isSymbolicLink();
  return directory === expected.directory
    && stat.dev === expected.device
    && stat.ino === expected.inode;
}

function compareEntryNames(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

async function lstatIfPresent(entryPath: string): Promise<BigIntStats | null> {
  return fs.lstat(entryPath, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
}

async function assertGuardedChain(
  chain: readonly GuardedQuarantineEntry[],
  assertRootCurrent: () => Promise<void>,
): Promise<void> {
  await assertRootCurrent();
  for (const entry of chain) {
    const current = await lstatIfPresent(entry.path);
    if (current === null || !guardedEntryMatches(entry, current)) {
      throw new DaemonQuarantineEntryChangedError(entry.path);
    }
  }
}

async function enumerateGuardedEntries(
  directory: GuardedQuarantineEntry,
): Promise<GuardedQuarantineEntry[]> {
  const names = (await fs.readdir(directory.path, { withFileTypes: true }))
    .map((entry) => entry.name)
    .sort(compareEntryNames);
  const entries: GuardedQuarantineEntry[] = [];
  for (const name of names) {
    const entryPath = path.join(directory.path, name);
    const stat = await lstatIfPresent(entryPath);
    if (stat === null) continue;
    entries.push({
      path: entryPath,
      device: stat.dev,
      inode: stat.ino,
      directory: stat.isDirectory() && !stat.isSymbolicLink(),
    });
  }
  return entries;
}

async function removeGuardedDirectory(
  directory: GuardedQuarantineEntry,
  ancestors: readonly GuardedQuarantineEntry[],
  assertRootCurrent: () => Promise<void>,
  deferredName: string | null,
): Promise<void> {
  const chain = [...ancestors, directory];
  await assertGuardedChain(chain, assertRootCurrent);
  const entries = await enumerateGuardedEntries(directory);
  await assertGuardedChain(chain, assertRootCurrent);
  const ordered = deferredName === null
    ? entries
    : [
      ...entries.filter((entry) => path.basename(entry.path) !== deferredName),
      ...entries.filter((entry) => path.basename(entry.path) === deferredName),
    ];
  for (const entry of ordered) {
    if (entry.directory) {
      await removeGuardedDirectory(entry, chain, assertRootCurrent, null);
      continue;
    }
    await assertGuardedChain([...chain, entry], assertRootCurrent);
    await fs.unlink(entry.path).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    });
  }
  await assertGuardedChain(chain, assertRootCurrent);
  try {
    await fs.rmdir(directory.path);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ENOENT") return;
    if (code === "ENOTEMPTY" || code === "EEXIST") {
      throw new DaemonQuarantineEntryChangedError(directory.path);
    }
    throw error;
  }
}

/**
 * Removes a quarantined session directory child by child under the threat
 * model above. Both live-session removal and orphan cleanup delete through
 * this one walk. A refusal or I/O failure propagates and leaves the remaining
 * entries in the quarantine.
 */
async function removeQuarantinedSessionTree(
  quarantinePath: string,
  identity: DaemonSessionDirectoryIdentity,
  assertRootCurrent: () => Promise<void>,
): Promise<void> {
  await removeGuardedDirectory(
    { path: quarantinePath, device: identity.device, inode: identity.inode, directory: true },
    [],
    assertRootCurrent,
    SESSION_OWNER_FILE,
  );
}

async function restoreQuarantinedSessionDirectory(
  quarantinePath: string,
  sessionDir: string,
  error: unknown,
): Promise<never> {
  try {
    await fs.rename(quarantinePath, sessionDir);
  } catch (restoreError) {
    throw new AggregateError(
      [error, restoreError],
      `Failed to restore refused daemon session directory: ${sessionDir}`,
      { cause: restoreError },
    );
  }
  throw error;
}

async function findPinnedDaemonSessionsRootPath(
  root: PinnedDaemonSessionsRoot,
): Promise<string> {
  const parent = path.dirname(root.path);
  const entries = await fs.readdir(parent, { withFileTypes: true });
  for (const entry of entries) {
    const candidatePath = path.join(parent, entry.name);
    const candidate = await fs.lstat(candidatePath, { bigint: true }).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (candidate !== null && daemonSessionsRootIdentityMatches(root, candidate)) {
      return candidatePath;
    }
  }
  throw new UnsafeDaemonSessionsRootError(root.path);
}

async function restoreQuarantinedSessionDirectoryInPinnedRoot(
  root: PinnedDaemonSessionsRoot,
  quarantineName: string,
  sessionId: string,
  error: unknown,
): Promise<never> {
  let pinnedRootPath: string;
  try {
    pinnedRootPath = await findPinnedDaemonSessionsRootPath(root);
  } catch (rootError) {
    throw new AggregateError(
      [error, rootError],
      `Failed to locate pinned daemon sessions root while restoring ${sessionId}`,
      { cause: rootError },
    );
  }
  return restoreQuarantinedSessionDirectory(
    path.join(pinnedRootPath, quarantineName),
    path.join(pinnedRootPath, sessionId),
    error,
  );
}

export async function removeSessionDirectory(
  sessionDir: string,
  expectedIdentity: DaemonSessionDirectoryIdentity,
  sessionsRootAuthority: DaemonSessionsRootAuthority,
): Promise<boolean> {
  const resolvedSessionDir = path.resolve(sessionDir);
  const sessionId = path.basename(resolvedSessionDir);
  const sessionsRoot = path.dirname(resolvedSessionDir);
  if (
    !GENERATED_UUID_PATTERN.test(sessionId)
    || path.join(sessionsRoot, sessionId) !== resolvedSessionDir
  ) {
    throw new UnsafeDaemonSessionDirectoryError(sessionDir);
  }
  const root = await pinDaemonSessionsRoot(sessionsRoot);
  let sessionHandle: fs.FileHandle | null = null;
  try {
    assertPinnedRootMatchesAuthority(root, sessionsRootAuthority);
    await assertPinnedDaemonSessionsRoot(root);
    const stat = await fs.lstat(resolvedSessionDir, { bigint: true }).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    await assertPinnedDaemonSessionsRoot(root);
    if (stat === null) return false;
    if (!daemonSessionDirectoryIdentityMatches(expectedIdentity, stat)) {
      throw new UnsafeDaemonSessionDirectoryError(sessionDir);
    }
    if (process.platform !== "win32") {
      try {
        sessionHandle = await fs.open(resolvedSessionDir, "r");
      } catch (error: unknown) {
        if (["ELOOP", "ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) {
          throw new UnsafeDaemonSessionDirectoryError(sessionDir);
        }
        throw error;
      }
      const anchored = await sessionHandle.stat({ bigint: true });
      if (!daemonSessionDirectoryIdentityMatches(expectedIdentity, anchored)) {
        throw new UnsafeDaemonSessionDirectoryError(sessionDir);
      }
    }
    await assertPinnedDaemonSessionsRoot(root);
    const current = await fs.lstat(resolvedSessionDir, { bigint: true }).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (
      current === null
      || !daemonSessionDirectoryIdentityMatches(expectedIdentity, current)
    ) {
      throw new UnsafeDaemonSessionDirectoryError(sessionDir);
    }

    const quarantineName = sessionQuarantineName(sessionId);
    const quarantinePath = path.join(sessionsRoot, quarantineName);
    try {
      await fs.rename(resolvedSessionDir, quarantinePath);
    } catch (error: unknown) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
    try {
      await assertPinnedDaemonSessionsRoot(root);
    } catch (error) {
      await restoreQuarantinedSessionDirectoryInPinnedRoot(
        root,
        quarantineName,
        sessionId,
        error,
      );
    }
    const quarantined = await fs.lstat(quarantinePath, { bigint: true }).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    const anchored = sessionHandle === null ? stat : await sessionHandle.stat({ bigint: true });
    if (
      quarantined === null
      || !daemonSessionDirectoryIdentityMatches(expectedIdentity, anchored)
      || !daemonSessionDirectoryIdentityMatches(expectedIdentity, quarantined)
    ) {
      await restoreQuarantinedSessionDirectoryInPinnedRoot(
        root,
        quarantineName,
        sessionId,
        new UnsafeDaemonSessionDirectoryError(sessionDir),
      );
    }
    try {
      await assertPinnedDaemonSessionsRoot(root);
    } catch (error) {
      await restoreQuarantinedSessionDirectoryInPinnedRoot(
        root,
        quarantineName,
        sessionId,
        error,
      );
    }
    // Deletion has begun: a refusal or failure from here leaves the remainder
    // in quarantine rather than restoring a partly removed session directory.
    await removeQuarantinedSessionTree(
      quarantinePath,
      expectedIdentity,
      () => assertPinnedDaemonSessionsRoot(root),
    );
    return true;
  } finally {
    await sessionHandle?.close();
    await root.handle?.close();
  }
}

type SessionDirectoryInspection =
  | {
    readonly status: "eligible";
    readonly identity: DaemonSessionDirectoryIdentity;
  }
  | { readonly status: "missing" }
  | { readonly status: "preserved"; readonly reason: SessionOrphanPreservationReason };

async function inspectSessionDirectory(
  sessionDir: string,
  sessionId: string,
  legacyUnmarkedPolicy: LegacyUnmarkedSessionPolicy,
): Promise<SessionDirectoryInspection> {
  const stat = await fs.lstat(sessionDir, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (stat === null) return { status: "missing" };
  if (stat.isSymbolicLink()) return { status: "preserved", reason: "SYMBOLIC_LINK" };
  if (!stat.isDirectory()) return { status: "preserved", reason: "NOT_DIRECTORY" };
  const identity = { device: stat.dev, inode: stat.ino };

  const markerPath = path.join(sessionDir, SESSION_OWNER_FILE);
  const markerStat = await fs.lstat(markerPath).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (markerStat === null) {
    return legacyUnmarkedPolicy === "remove"
      ? { status: "eligible", identity }
      : { status: "preserved", reason: "LEGACY_SESSION_UNMARKED" };
  }
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    return { status: "preserved", reason: "UNSAFE_OWNERSHIP_MARKER" };
  }

  let markerSource: string;
  try {
    markerSource = await fs.readFile(markerPath, "utf-8");
  } catch {
    return { status: "preserved", reason: "UNREADABLE_OWNERSHIP_MARKER" };
  }
  try {
    const parsed = JSON.parse(markerSource) as unknown;
    return isSessionOwnerRecord(parsed, sessionId)
      ? { status: "eligible", identity }
      : { status: "preserved", reason: "MALFORMED_OWNERSHIP_MARKER" };
  } catch {
    return { status: "preserved", reason: "MALFORMED_OWNERSHIP_MARKER" };
  }
}

const QUARANTINE_PRESERVATION_REASONS: Readonly<
  Record<SessionOrphanPreservationReason, SessionOrphanPreservationReason>
> = {
  UNKNOWN_ENTRY_NAME: "UNKNOWN_ENTRY_NAME",
  LEGACY_SESSION_UNMARKED: "QUARANTINE_UNMARKED",
  NOT_DIRECTORY: "QUARANTINE_NOT_DIRECTORY",
  SYMBOLIC_LINK: "QUARANTINE_SYMBOLIC_LINK",
  UNSAFE_OWNERSHIP_MARKER: "QUARANTINE_UNSAFE_OWNERSHIP_MARKER",
  UNREADABLE_OWNERSHIP_MARKER: "QUARANTINE_UNREADABLE_OWNERSHIP_MARKER",
  MALFORMED_OWNERSHIP_MARKER: "QUARANTINE_MALFORMED_OWNERSHIP_MARKER",
  QUARANTINE_SYMBOLIC_LINK: "QUARANTINE_SYMBOLIC_LINK",
  QUARANTINE_NOT_DIRECTORY: "QUARANTINE_NOT_DIRECTORY",
  QUARANTINE_UNMARKED: "QUARANTINE_UNMARKED",
  QUARANTINE_UNSAFE_OWNERSHIP_MARKER: "QUARANTINE_UNSAFE_OWNERSHIP_MARKER",
  QUARANTINE_UNREADABLE_OWNERSHIP_MARKER: "QUARANTINE_UNREADABLE_OWNERSHIP_MARKER",
  QUARANTINE_MALFORMED_OWNERSHIP_MARKER: "QUARANTINE_MALFORMED_OWNERSHIP_MARKER",
  STAGING_SYMBOLIC_LINK: "STAGING_SYMBOLIC_LINK",
  STAGING_NOT_DIRECTORY: "STAGING_NOT_DIRECTORY",
  STAGING_UNEXPECTED_CONTENT: "STAGING_UNEXPECTED_CONTENT",
};

type StrandedQuarantineOutcome =
  | { readonly status: "removed" }
  | { readonly status: "missing" }
  | { readonly status: "preserved"; readonly reason: SessionOrphanPreservationReason };

/**
 * Finishes a removal that a crash or refusal left in quarantine. The entry's
 * name already matched the exact generated quarantine pattern. It must still be
 * a real directory (never a link) carrying a valid ownership marker for the
 * session UUID embedded in that name, the same ownership test orphan cleanup
 * applies to a UUID directory, whatever the legacy-unmarked policy. A verified
 * quarantine is removed with the guarded walk; everything inside it is treated
 * as daemon-owned scratch. Anything else is preserved with a quarantine-specific
 * reason.
 */
async function completeStrandedQuarantine(
  root: PinnedDaemonSessionsRoot,
  quarantinePath: string,
  sessionId: string,
): Promise<StrandedQuarantineOutcome> {
  const inspection = await inspectSessionDirectory(quarantinePath, sessionId, "preserve");
  await assertPinnedDaemonSessionsRoot(root);
  if (inspection.status === "missing") return inspection;
  if (inspection.status === "preserved") {
    return { status: "preserved", reason: QUARANTINE_PRESERVATION_REASONS[inspection.reason] };
  }
  await removeQuarantinedSessionTree(
    quarantinePath,
    inspection.identity,
    () => assertPinnedDaemonSessionsRoot(root),
  );
  return { status: "removed" };
}

export async function removeSessionOrphanDirectories(
  sessionsRoot: string,
  liveSessionIds: ReadonlySet<string>,
  legacyUnmarkedPolicy: LegacyUnmarkedSessionPolicy,
  sessionsRootAuthority: DaemonSessionsRootAuthority,
): Promise<SessionOrphanRemovalResult> {
  const root = await pinDaemonSessionsRoot(sessionsRoot);
  try {
    assertPinnedRootMatchesAuthority(root, sessionsRootAuthority);
    const entries = await fs.readdir(sessionsRoot, { withFileTypes: true });
    await assertPinnedDaemonSessionsRoot(root);
    let removed = 0;
    const failures: SessionOrphanRemovalFailure[] = [];
    const preservedEntries: SessionOrphanPreservedEntry[] = [];
    for (const entry of entries) {
      const sessionId = entry.name;
      const sessionPath = path.join(sessionsRoot, sessionId);
      const stagedSessionId = SESSION_STAGING_PATTERN.exec(entry.name)?.[1];
      if (stagedSessionId !== undefined) {
        // A protected session may still be under construction in this process.
        if (liveSessionIds.has(stagedSessionId)) continue;
        await assertPinnedDaemonSessionsRoot(root);
        const outcome = await removeAbandonedSessionStaging(root, sessionPath)
          .catch((error: unknown) => ({ status: "failed" as const, error }));
        if (outcome.status === "removed") {
          removed++;
        } else if (outcome.status === "preserved") {
          preservedEntries.push({ entryName: entry.name, path: sessionPath, reason: outcome.reason });
        } else if (outcome.status === "failed") {
          failures.push({ sessionId: stagedSessionId, path: sessionPath, error: outcome.error });
        }
        continue;
      }
      const quarantinedSessionId = SESSION_QUARANTINE_PATTERN.exec(entry.name)?.[1];
      if (quarantinedSessionId !== undefined) {
        // A protected session may own a removal still in flight in this process.
        if (liveSessionIds.has(quarantinedSessionId)) continue;
        await assertPinnedDaemonSessionsRoot(root);
        const outcome = await completeStrandedQuarantine(
          root,
          sessionPath,
          quarantinedSessionId,
        ).catch((error: unknown) => ({ status: "failed" as const, error }));
        if (outcome.status === "removed") {
          removed++;
        } else if (outcome.status === "preserved") {
          preservedEntries.push({ entryName: entry.name, path: sessionPath, reason: outcome.reason });
        } else if (outcome.status === "failed") {
          failures.push({ sessionId: quarantinedSessionId, path: sessionPath, error: outcome.error });
        }
        continue;
      }
      if (!GENERATED_UUID_PATTERN.test(sessionId)) {
        preservedEntries.push({
          entryName: sessionId,
          path: sessionPath,
          reason: "UNKNOWN_ENTRY_NAME",
        });
        continue;
      }
      if (liveSessionIds.has(sessionId)) continue;
      await assertPinnedDaemonSessionsRoot(root);
      let inspection: SessionDirectoryInspection;
      try {
        inspection = await inspectSessionDirectory(
          sessionPath,
          sessionId,
          legacyUnmarkedPolicy,
        );
      } catch (error) {
        failures.push({ sessionId, path: sessionPath, error });
        continue;
      }
      await assertPinnedDaemonSessionsRoot(root);
      if (inspection.status === "missing") continue;
      if (inspection.status === "preserved") {
        preservedEntries.push({
          entryName: sessionId,
          path: sessionPath,
          reason: inspection.reason,
        });
        continue;
      }
      try {
        const quarantineName = sessionQuarantineName(sessionId);
        const quarantinePath = path.join(sessionsRoot, quarantineName);
        try {
          await fs.rename(sessionPath, quarantinePath);
        } catch (error: unknown) {
          if (errorCode(error) === "ENOENT") continue;
          throw error;
        }
        try {
          await assertPinnedDaemonSessionsRoot(root);
        } catch (error) {
          await restoreQuarantinedSessionDirectoryInPinnedRoot(
            root,
            quarantineName,
            sessionId,
            error,
          );
        }
        const quarantined = await fs.lstat(quarantinePath, { bigint: true }).catch((error: unknown) => {
          if (errorCode(error) === "ENOENT") return null;
          throw error;
        });
        if (
          quarantined === null
          || !daemonSessionDirectoryIdentityMatches(inspection.identity, quarantined)
        ) {
          await restoreQuarantinedSessionDirectoryInPinnedRoot(
            root,
            quarantineName,
            sessionId,
            new UnsafeDaemonSessionDirectoryError(sessionPath),
          );
        }
        try {
          await assertPinnedDaemonSessionsRoot(root);
        } catch (error) {
          await restoreQuarantinedSessionDirectoryInPinnedRoot(
            root,
            quarantineName,
            sessionId,
            error,
          );
        }
        await removeQuarantinedSessionTree(
          quarantinePath,
          inspection.identity,
          () => assertPinnedDaemonSessionsRoot(root),
        );
        removed++;
      } catch (error) {
        failures.push({ sessionId, path: sessionPath, error });
      }
    }
    return { removed, failures, preservedEntries };
  } finally {
    await root.handle?.close();
  }
}

export const nodeDaemonSessionStorage: DaemonSessionStorage = Object.freeze({
  captureSessionDirectoryIdentity,
  writeSessionOwnershipMarker,
  publishStagedSessionDirectory,
  removeSessionStagingDirectory,
  removeSessionDirectory,
  removeSessionOrphanDirectories,
});
