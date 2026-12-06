// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import {
  refusingBeneathRootOpener,
  type BeneathRootOpener,
} from "./opened-resource.js";

export interface BeneathRootPolicy {
  readonly maxBytes?: number;
  readonly mountCrossing?: "deny" | "allow";
}

export interface OpenRootOptions {
  readonly platform?: NodeJS.Platform;
  readonly policy?: BeneathRootPolicy;
  readonly mountInfo?: () => string;
}

export interface HeldDirectory {
  readonly opener: BeneathRootOpener;
  close(): Promise<void>;
}

/** RED stub: no platform is implemented yet, so every read is refused. */
export function openRootDirectory(_rootPath: string, _options?: OpenRootOptions): Promise<HeldDirectory> {
  return Promise.resolve({ opener: refusingBeneathRootOpener(), close: () => Promise.resolve() });
}
