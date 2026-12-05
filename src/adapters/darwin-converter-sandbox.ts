import type { ConverterSandbox } from "../ports/converter-sandbox.js";

export interface DarwinConverterSandboxOptions {
  readonly scratchRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly sandboxExecPath?: string;
  readonly memorySampleIntervalMs?: number;
}

export function createDarwinConverterSandbox(_options: DarwinConverterSandboxOptions): ConverterSandbox {
  return { run: () => Promise.reject(new Error("not implemented")) };
}
