# graft-echo-host

Native host skeleton for protocol `graft-echo-host/1` (B1' task T3,
[flyingrobots/graft#377](https://github.com/flyingrobots/graft/issues/377)).
It speaks framed JSON Lines on stdin and stdout, reports its protocol, binary
identity and pinned Echo revision in `hello`, and owns no history. Nothing in
Graft starts it yet.

## Build

```sh
cargo build --locked --release
```

Use one shared target directory across checkouts with `CARGO_TARGET_DIR`.
The host does not link Echo yet; the pin `d1701c13` is a reported constant until
package registration (T4).

## Run

```sh
graft-echo-host [--indexer] [--max-frame-bytes N] [--max-requests-in-flight N] \
                [--max-queued-responses N] [--max-response-bytes N]
```

`--indexer` grants the committed-history indexer role. The role is a launch
argument and is never read from a frame. Limits default to the schema's
`x-limits` and must stay inside its maxima. Diagnostics go to stderr and name an
outcome only.

## Test

The conformance suite drives the host through a process transport:

```sh
node_modules/.bin/vitest run test/unit/echo-host/native-host.conformance.test.ts
cargo test --locked --features test-hooks
```

The `test-hooks` feature adds identity overrides, a fault plan, an effects file
and a control descriptor. A default build rejects those flags.
