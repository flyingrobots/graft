// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import type { FileHandle } from "node:fs/promises";
import { OpenedResourceRefusal, type OpenedObjectReader } from "../operations/opened-resource.js";

export interface FileObjectReaderOptions {
  /** Largest object read, in bytes. Default 64 MiB. */
  readonly maxBytes?: number;
  /** Test seam: runs between the size check and the read, to model a growing file. */
  readonly afterStat?: () => void | Promise<void>;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Reads one descriptor the host already opened (G3.1).
 *
 * The descriptor, not a pathname, is the object: the type check and the read
 * both use it, so replacing the path afterwards cannot change what is read.
 * Anything that is not a regular file is refused before a byte is read, and the
 * bound applies to the bytes actually read as well as to the reported size, so
 * a file that grows after the size check is still refused. Every read starts at
 * offset 0, so repeated reads agree. The host should open with `O_NONBLOCK` so
 * opening a FIFO cannot block. Messages carry no host path.
 */
export function createFileObjectReader(handle: FileHandle, options: FileObjectReaderOptions = {}): OpenedObjectReader {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer");
  }
  const afterStat = options.afterStat;
  return {
    async readBytes(): Promise<Uint8Array> {
      const info = await handle.stat();
      if (!info.isFile()) throw new OpenedResourceRefusal("SPECIAL_FILE", "the object is not a regular file");
      if (info.size > maxBytes) throw new OpenedResourceRefusal("TOO_LARGE", "the object exceeds the read bound");
      if (afterStat !== undefined) await afterStat();
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const chunk = Buffer.allocUnsafe(Math.min(65536, maxBytes - total + 1));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) throw new OpenedResourceRefusal("TOO_LARGE", "the object exceeds the read bound");
        chunks.push(chunk.subarray(0, bytesRead));
      }
      return new Uint8Array(Buffer.concat(chunks));
    },
  };
}
