// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { sha256Hex } from "../contracts/sha256.js";
import {
  OpenedResourceRefusal,
  refusingBeneathRootOpener,
  type BeneathRootOpener,
  type DirectoryEntry,
  type DirectoryListing,
} from "../operations/opened-resource.js";

/**
 * Race-safe traversal beneath a held directory (G2.6).
 *
 * Node has no `openat`, so each supported platform builds an anchored open from
 * what its kernel offers. A component that changes while a read runs can make
 * that read fail; it cannot make it return an object from outside the root.
 * Platforms with no such primitive are refused, never read by pathname.
 *
 * - Linux: one directory at a time, `/proc/self/fd/<held fd>/<name>` opened
 *   with `O_NOFOLLOW`, so the kernel resolves exactly one name against a held
 *   directory and refuses a symlink at that step. Mount crossing is checked
 *   against the object's resolved location and `/proc/self/mountinfo`, because
 *   a bind mount shares `st_dev` with its parent.
 * - macOS: one open with `O_NOFOLLOW_ANY`, which refuses a symlink at any
 *   component, identity checks on the root around the open, and then
 *   `F_GETPATH` on both the opened file and the held root handle: the file's
 *   kernel-reported location must lie beneath the held root's. A root or
 *   ancestor renamed away and restored during the open leaves the file's
 *   location outside the held root and is refused. Node has no `fcntl`, so a
 *   short `perl` helper inherits both descriptors and prints their paths; if
 *   it cannot run, the read is refused.
 *
 * Messages and codes carry no host path.
 */

export interface BeneathRootPolicy {
  /** Largest file read, in bytes. Default 64 MiB. */
  readonly maxBytes?: number;
  /** `deny` (default) refuses paths that leave the root's file system or mount. */
  readonly mountCrossing?: "deny" | "allow";
}

export interface OpenRootOptions {
  readonly platform?: NodeJS.Platform;
  readonly policy?: BeneathRootPolicy;
  /** Test seam: the text of `/proc/self/mountinfo`. */
  readonly mountInfo?: () => string | Promise<string>;
  /** Test seam (macOS): run inside the open window, to model a racing writer. */
  readonly testHooks?: {
    readonly beforeOpen?: () => void | Promise<void>;
    readonly afterOpen?: () => void | Promise<void>;
  };
}

export interface HeldDirectory {
  readonly opener: BeneathRootOpener;
  close(): Promise<void>;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** `O_NOFOLLOW_ANY` from macOS `<sys/fcntl.h>`; Node does not export it. */
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;
const DIR_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;

function refuse(code: ConstructorParameters<typeof OpenedResourceRefusal>[0], detail: string): never {
  throw new OpenedResourceRefusal(code, detail);
}

function errnoOf(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : "UNKNOWN";
}

/** Maps a kernel error to a refusal without echoing the host path. */
function refusalFromErrno(error: unknown, isSymlink: boolean): never {
  const code = errnoOf(error);
  if (code === "ELOOP" || isSymlink) refuse("SYMLINK_REFUSED", "a path component is a symbolic link");
  if (code === "ENOENT" || code === "ENOTDIR") refuse("NOT_FOUND", "no such file beneath the root");
  return refuse("OPEN_FAILED", `the file could not be opened (${code})`);
}

async function closeQuietly(handle: FileHandle | null): Promise<void> {
  if (handle === null) return;
  try {
    await handle.close();
  } catch {
    // already closed
  }
}

function entryKind(entry: Dirent): DirectoryEntry["kind"] {
  if (entry.isSymbolicLink()) return "other";
  if (entry.isDirectory()) return "directory";
  return entry.isFile() ? "file" : "other";
}

/**
 * The listing of one held directory: entries sorted by name, and a watermark
 * over the directory's device and inode plus every `kind:name`. A directory
 * replaced by another with the same names has a different inode, so it has a
 * different watermark.
 */
function listingOf(identity: { readonly dev: number; readonly ino: number }, dirents: readonly Dirent[]): DirectoryListing {
  const entries = dirents
    .map((entry) => ({ name: entry.name, kind: entryKind(entry) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const text = [`${String(identity.dev)}:${String(identity.ino)}`, ...entries.map((e) => `${e.kind}:${e.name}`)].join("\n");
  return { entries, watermark: `sha256:${sha256Hex(new TextEncoder().encode(text))}` };
}

/** Reads an opened regular file up to `maxBytes`, refusing anything else. */
async function readRegularFile(handle: FileHandle, maxBytes: number): Promise<Uint8Array> {
  const info = await handle.stat();
  if (!info.isFile()) refuse("SPECIAL_FILE", "the object is not a regular file");
  if (info.size > maxBytes) refuse("TOO_LARGE", "the file exceeds the read bound");
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(65536, maxBytes - total + 1));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) refuse("TOO_LARGE", "the file exceeds the read bound");
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

function mountPointsOf(mountInfo: string): Set<string> {
  const points = new Set<string>();
  for (const line of mountInfo.split("\n")) {
    const field = line.split(" ")[4];
    if (field !== undefined) points.add(unescapeMountField(field));
  }
  return points;
}

/** Counts in-flight reads so `close` can wait for them before releasing the root. */
class ReadGate {
  private active = 0;
  private closing = false;
  private idle: (() => void) | null = null;

  enter(): void {
    if (this.closing) refuse("ROOT_CLOSED", "the root handle was closed");
    this.active += 1;
  }

  leave(): void {
    this.active -= 1;
    if (this.active === 0) this.idle?.();
  }

  async drain(): Promise<void> {
    this.closing = true;
    if (this.active > 0) await new Promise<void>((resolve) => { this.idle = resolve; });
  }
}

/** Kernel-reported locations (F_GETPATH) of two held descriptors, via a perl helper. */
function darwinPathsOf(rootFd: number, fileFd: number): Promise<{ root: string; file: string }> {
  const script =
    'for $n (3,4){open(F,"<&=$n")||exit 2;$b="\\0" x 1024;fcntl(F,50,$b)||exit 3;$b=~s/\\0.*//s;print "$b\\0"}';
  const unknown = (): OpenedResourceRefusal =>
    new OpenedResourceRefusal("TRAVERSAL_UNSUPPORTED", "the opened file's location cannot be determined");
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/perl", ["-e", script], { stdio: ["ignore", "pipe", "ignore", rootFd, fileFd] });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => { reject(unknown()); });
    child.on("close", (code) => {
      const [root, file] = Buffer.concat(chunks).toString("utf8").split("\0");
      if (code !== 0 || root === undefined || file === undefined || root === "" || file === "") {
        reject(unknown());
        return;
      }
      resolve({ root, file });
    });
  });
}

async function linuxOpener(
  rootPath: string,
  options: OpenRootOptions,
  maxBytes: number,
  denyMounts: boolean,
): Promise<HeldDirectory | null> {
  try {
    await stat("/proc/self/fd");
  } catch {
    return null;
  }
  const rootHandle = await open(rootPath, constants.O_RDONLY | constants.O_DIRECTORY);
  const rootDev = (await rootHandle.stat()).dev;
  const gate = new ReadGate();

  const readMounts = async (): Promise<Set<string>> => {
    try {
      return mountPointsOf(await (options.mountInfo?.() ?? readFile("/proc/self/mountinfo", "utf8")));
    } catch {
      return refuse("TRAVERSAL_UNSUPPORTED", "mount boundaries cannot be determined");
    }
  };

  const openBeneath = async (relativePath: string): Promise<Uint8Array> => {
    gate.enter();
    try {
      return await openBeneathGated(relativePath);
    } finally {
      gate.leave();
    }
  };

  const openBeneathGated = async (relativePath: string): Promise<Uint8Array> => {
    const names = relativePath.split("/");
    const leaf = names[names.length - 1] ?? "";
    let dir: FileHandle = rootHandle;
    let file: FileHandle | null = null;
    try {
      for (const name of names.slice(0, -1)) {
        const anchored = `/proc/self/fd/${String(dir.fd)}/${name}`;
        let next: FileHandle;
        try {
          next = await open(anchored, DIR_FLAGS);
        } catch (error) {
          const isLink = await lstat(anchored).then((s) => s.isSymbolicLink(), () => false);
          return refusalFromErrno(error, isLink);
        }
        if (dir !== rootHandle) await closeQuietly(dir);
        dir = next;
        if (denyMounts && (await dir.stat()).dev !== rootDev) {
          refuse("MOUNT_CROSSING", "the path crosses a file system boundary");
        }
      }
      const anchored = `/proc/self/fd/${String(dir.fd)}/${leaf}`;
      try {
        file = await open(anchored, READ_FLAGS);
      } catch (error) {
        const isLink = await lstat(anchored).then((s) => s.isSymbolicLink(), () => false);
        return refusalFromErrno(error, isLink);
      }
      const here = await readlink(`/proc/self/fd/${String(file.fd)}`);
      const rootNow = await readlink(`/proc/self/fd/${String(rootHandle.fd)}`);
      if (!here.startsWith(`${rootNow}/`)) refuse("PATH_OUTSIDE_ROOT", "the object is not beneath the root");
      if (denyMounts) {
        if ((await file.stat()).dev !== rootDev) refuse("MOUNT_CROSSING", "the path crosses a file system boundary");
        const mounts = await readMounts();
        const below = here.slice(rootNow.length + 1).split("/");
        let prefix = rootNow;
        for (const name of below) {
          prefix = `${prefix}/${name}`;
          if (mounts.has(prefix)) refuse("MOUNT_CROSSING", "the path crosses a mount point");
        }
      }
      return await readRegularFile(file, maxBytes);
    } finally {
      await closeQuietly(file);
      if (dir !== rootHandle) await closeQuietly(dir);
    }
  };

  const listBeneathGated = async (relativeDirectory: string): Promise<DirectoryListing> => {
    const names = relativeDirectory === "" ? [] : relativeDirectory.split("/");
    let dir: FileHandle = rootHandle;
    try {
      for (const name of names) {
        const anchored = `/proc/self/fd/${String(dir.fd)}/${name}`;
        let next: FileHandle;
        try {
          next = await open(anchored, DIR_FLAGS);
        } catch (error) {
          const isLink = await lstat(anchored).then((s) => s.isSymbolicLink(), () => false);
          return refusalFromErrno(error, isLink);
        }
        if (dir !== rootHandle) await closeQuietly(dir);
        dir = next;
        if (denyMounts && (await dir.stat()).dev !== rootDev) {
          refuse("MOUNT_CROSSING", "the path crosses a file system boundary");
        }
      }
      const here = await readlink(`/proc/self/fd/${String(dir.fd)}`);
      const rootNow = await readlink(`/proc/self/fd/${String(rootHandle.fd)}`);
      if (here !== rootNow && !here.startsWith(`${rootNow}/`)) refuse("PATH_OUTSIDE_ROOT", "the directory is not beneath the root");
      if (denyMounts && here !== rootNow) {
        const mounts = await readMounts();
        let prefix = rootNow;
        for (const name of here.slice(rootNow.length + 1).split("/")) {
          prefix = `${prefix}/${name}`;
          if (mounts.has(prefix)) refuse("MOUNT_CROSSING", "the path crosses a mount point");
        }
      }
      const identity = await dir.stat();
      const dirents = await readdir(`/proc/self/fd/${String(dir.fd)}`, { withFileTypes: true });
      return listingOf(identity, dirents);
    } finally {
      if (dir !== rootHandle) await closeQuietly(dir);
    }
  };

  const listBeneath = async (relativeDirectory: string): Promise<DirectoryListing> => {
    gate.enter();
    try {
      return await listBeneathGated(relativeDirectory);
    } finally {
      gate.leave();
    }
  };

  return {
    opener: { openBeneath, listBeneath },
    close: async () => {
      await gate.drain();
      await closeQuietly(rootHandle);
    },
  };
}

async function darwinOpener(rootPath: string, options: OpenRootOptions, maxBytes: number, denyMounts: boolean): Promise<HeldDirectory> {
  const rootReal = await realpath(rootPath);
  const rootHandle = await open(rootReal, constants.O_RDONLY | constants.O_DIRECTORY);
  const rootInfo = await rootHandle.stat();
  const gate = new ReadGate();

  const rootIntact = async (): Promise<boolean> => {
    try {
      const now = await stat(rootReal);
      return now.dev === rootInfo.dev && now.ino === rootInfo.ino;
    } catch {
      return false;
    }
  };

  const openBeneath = async (relativePath: string): Promise<Uint8Array> => {
    gate.enter();
    try {
      return await openBeneathGated(relativePath);
    } finally {
      gate.leave();
    }
  };

  const openBeneathGated = async (relativePath: string): Promise<Uint8Array> => {
    if (!(await rootIntact())) refuse("ROOT_CHANGED", "the root was moved or replaced");
    let file: FileHandle | null = null;
    try {
      await options.testHooks?.beforeOpen?.();
      try {
        file = await open(`${rootReal}/${relativePath}`, (READ_FLAGS & ~constants.O_NOFOLLOW) | DARWIN_O_NOFOLLOW_ANY);
      } catch (error) {
        return refusalFromErrno(error, false);
      } finally {
        await options.testHooks?.afterOpen?.();
      }
      if (!(await rootIntact())) refuse("ROOT_CHANGED", "the root was moved or replaced");
      const where = await darwinPathsOf(rootHandle.fd, file.fd);
      if (!where.file.startsWith(`${where.root}/`)) refuse("PATH_OUTSIDE_ROOT", "the object is not beneath the root");
      if (denyMounts && (await file.stat()).dev !== rootInfo.dev) {
        refuse("MOUNT_CROSSING", "the path crosses a file system boundary");
      }
      return await readRegularFile(file, maxBytes);
    } finally {
      await closeQuietly(file);
    }
  };

  const listBeneathGated = async (relativeDirectory: string): Promise<DirectoryListing> => {
    if (!(await rootIntact())) refuse("ROOT_CHANGED", "the root was moved or replaced");
    const anchored = relativeDirectory === "" ? rootReal : `${rootReal}/${relativeDirectory}`;
    let dir: FileHandle | null = null;
    try {
      try {
        dir = await open(anchored, (DIR_FLAGS & ~constants.O_NOFOLLOW) | DARWIN_O_NOFOLLOW_ANY);
      } catch (error) {
        return refusalFromErrno(error, false);
      }
      const where = await darwinPathsOf(rootHandle.fd, dir.fd);
      if (where.file !== where.root && !where.file.startsWith(`${where.root}/`)) {
        refuse("PATH_OUTSIDE_ROOT", "the directory is not beneath the root");
      }
      const identity = await dir.stat();
      if (denyMounts && identity.dev !== rootInfo.dev) refuse("MOUNT_CROSSING", "the path crosses a file system boundary");
      const dirents = await readdir(anchored, { withFileTypes: true });
      // Node cannot read a directory by descriptor here, so the names were read by path:
      // the held directory must still be what that path names, and the root must be intact.
      const after = await stat(anchored).catch(() => null);
      if (after === null || after.dev !== identity.dev || after.ino !== identity.ino || !(await rootIntact())) {
        refuse("ROOT_CHANGED", "the directory was replaced during enumeration");
      }
      return listingOf(identity, dirents);
    } finally {
      await closeQuietly(dir);
    }
  };

  const listBeneath = async (relativeDirectory: string): Promise<DirectoryListing> => {
    gate.enter();
    try {
      return await listBeneathGated(relativeDirectory);
    } finally {
      gate.leave();
    }
  };

  return {
    opener: { openBeneath, listBeneath },
    close: async () => {
      await gate.drain();
      await closeQuietly(rootHandle);
    },
  };
}

/**
 * Holds `rootPath` open and returns an opener for reads beneath it. The root is
 * canonicalized once, here, by the caller's authority; reads never see it.
 * Returns an opener that refuses every read where the platform cannot keep the
 * traversal guarantee.
 */
export async function openRootDirectory(rootPath: string, options: OpenRootOptions = {}): Promise<HeldDirectory> {
  const platform = options.platform ?? process.platform;
  const maxBytes = options.policy?.maxBytes ?? DEFAULT_MAX_BYTES;
  const denyMounts = (options.policy?.mountCrossing ?? "deny") === "deny";
  const unsupported: HeldDirectory = { opener: refusingBeneathRootOpener(), close: () => Promise.resolve() };
  if (platform !== process.platform) return unsupported;
  if (platform === "linux") return (await linuxOpener(rootPath, options, maxBytes, denyMounts)) ?? unsupported;
  if (platform === "darwin") return darwinOpener(rootPath, options, maxBytes, denyMounts);
  return unsupported;
}
