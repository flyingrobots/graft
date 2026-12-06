import type { HostOptions, HostTransport } from "./transport.js";

/** RED stub: replaced by the real fake in the GREEN commit. */
export class FakeHost implements HostTransport {
  constructor(_options: HostOptions) {}
  write(_bytes: Uint8Array): void {}
  readLine(_timeoutMs: number): Promise<Uint8Array | null> {
    return Promise.resolve(null);
  }
  stderr(): string {
    return "";
  }
  release(): void {}
  close(): Promise<void> {
    return Promise.resolve();
  }
}

export const FAKE_IDENTITY = { binary: "fake", echoPin: "fake", package: "fake" } as const;
