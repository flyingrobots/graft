---
title: "B1' T6: a durable occurrence for each operation"
kind: design-packet
status: active
legend: CORE
source_issue: flyingrobots/graft#382
parent: docs/design/CORE_b1-echo-host.md
---

# B1' T6: a durable occurrence for each operation

Source issue: [flyingrobots/graft#382](https://github.com/flyingrobots/graft/issues/382)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md), task T6 (Table 8), sections Occurrence identity and Outcome stages

## Hill

Each host mutation is bound to one occurrence (registration, context, operation, basis, input digest) that Echo records in the namespace WAL in the same append that admits the operation. Reusing an occurrence with a different binding is refused `occurrence-conflict`, and `status` returns the latest stage of a known occurrence. A generated mutation proves it. Recovering occurrences after a crash is T7; no part of Graft submits mutations yet.

## Acceptance criteria

- The occurrence and stages conformance groups pass against the native host running on a real Echo WAL.
- Reusing an occurrence with a different binding is refused `occurrence-conflict`; the same binding resubmitted adds no second effect.
- `status` of a known occurrence returns its latest stage; an unknown occurrence is reported unknown.
- An admitted, unsettled occurrence is never reported `committed`.

## Decisions

1. Where the record lives. The binding is the variable payload of one generated mutation, `recordOccurrence`. The host submits it with `submit_intent_with_runtime_wal_ack`, so the intent that carries the binding is the WAL acceptance transaction: the record and the operation are one append, and the `admitted` frame is sent only after Echo acknowledges it. The tick that applies the mutation commits the occurrence node with the effect. A side database is rejected: it can diverge from the effect.
2. Generated mutation. `recordOccurrence` is declared in the package schema and lowered by the pinned generator. The host supplies only the executor and footprint the generated `record_occurrence_contract_rule` takes; it writes no rule of its own. Until real structural operations exist, `operation` is data inside the binding, and every operation name is carried by this one mutation.
3. Stages. `received` is sent before anything durable. `admitted` follows the WAL acknowledgement. `committed` requires Echo to report the intent `Applied` after the scheduler tick. A rejected tick is `refused` with code `rejected`. A WAL failure leaves the occurrence `indeterminate`, never guessed.
4. Status. The host keeps an index from occurrence identity to binding and latest stage, fed by its own admissions. An admitted occurrence that has not settled is reported `indeterminate`. Rebuilding the index from the WAL after a restart is T7; a restart in T6 starts with an empty index over a WAL that already holds the records.
5. Storage. `--wal-dir <path>` selects a filesystem WAL for the namespace; without it the WAL is in memory and nothing survives the process. The daemon passes the directory through `hostArgs` when it is wired (flyingrobots/graft#452). Ordinary requests never carry paths.
6. Idempotence. A resubmission with the identical binding returns the recorded stage and adds no second intent; Echo's own submission identity is a second guard.
7. Budget. Each occurrence adds one intent record and one node with a bounded atom (identity, four names and two digests, each under 256 UTF-16 units). Table 1a budgets 400 bytes per fact for bulk ticks. An occurrence applies in its own tick, so it also carries a tick, receipt and WAL transaction overhead: measured at about 5.9 KB per occurrence on macOS (100 sequential occurrences), and the test in `test/unit/echo-host/native-host.occurrence.test.ts` (sustained run) holds it under an 8 KiB ceiling. Occurrence-per-tick is therefore the cost model for single operations; batching facts into one tick is how the 400-byte budget is reached.

## Playback questions

- Does the WAL hold the binding once `admitted` is sent? A test reads the WAL files after the frame.
- Can a changed binding ever reach Echo? No: the conflict is decided before submission.

## Non-goals

Crash recovery of occurrences and rebuilding the index (T7), indexer-role enforcement at admission (T12), WAL lease exclusivity proof (T10), real structural mutations.
