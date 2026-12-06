---
title: "B1' T3: the native host skeleton"
kind: design-packet
status: draft
legend: CORE
source_issue: flyingrobots/graft#377
parent: docs/design/CORE_b1-echo-host.md
---

# B1' T3: the native host skeleton

Source issue: [flyingrobots/graft#377](https://github.com/flyingrobots/graft/issues/377)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md), task T3 (Table 8)

## Hill

A Rust binary, `native/graft-echo-host`, speaks `graft-echo-host/1` over stdin and stdout and passes the framing, envelope, limits, occurrence, stages, compatibility, diagnostics and authorization groups of the T2 conformance suite through a process transport. It owns no history and nothing in Graft starts it.

## Acceptance criteria

- The shared suite passes against the native host through the process transport, with the fake-modelable groups run and the real-only groups still skipped as not implemented.
- Stdout carries only frames the T1 schema accepts; diagnostics go to stderr and name an outcome only.
- A `hello` that reports a different binary, Echo pin or package identity is detected as a mismatch by the client check.

## Decisions

1. No Echo dependency yet. The pin `d1701c13` is a constant the host reports; linking Echo belongs to T4, which registers the package. The skeleton therefore builds without an Echo checkout.
2. Framing follows the fake and Jim's `frame.rs`: one line under a byte limit, an oversized line discarded while it is read, and the request id recovered from the first 512 bytes.
3. Strict decoding is a hand-written check of the T1 schema's request definition on a `serde_json` value. The suite validates every response against the schema, and the process transport rejects a stdout line that is not a frame.
4. Queue limit. Responses produced while one batch of input is handled are queued and flushed after the batch. A client that pipelines more than `maxQueuedResponses` requests in one write gets a typed `exhausted` refusal, never a dropped frame.
5. Test hooks live behind the cargo feature `test-hooks` and are absent from a default build. The feature adds identity overrides, a fault plan, an effects file and a control descriptor (fd 3). Over fd 3 the transport sends `pull <n>` and `release <n>`, where `n` is the number of stdin bytes written so far; the host acts on a command only after it has consumed `n` bytes. In that mode the host holds output until a pull, so "unread responses" is exact and the queue test is deterministic. The role is a launch argument (`--indexer`), never read from a frame.
6. Response size is bounded by construction in T3 (fixed-shape frames). The `responseBytes` refusal is produced by the fault plan only, as in the fake; real enforcement arrives with variable-size bodies.

## Playback questions

- Does a pin mismatch fail closed? The compatibility group shows the client check fails for each identity field.
- Can diagnostics leak? The diagnostics group sends content, paths and ids and asserts none reach stderr.

## Non-goals

Package registration (T4), occurrences durable in a WAL (T6), the daemon (T9), crash recovery, ownership and corruption groups (T7, T10).
