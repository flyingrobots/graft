---
title: "B1' T7: recover occurrences after a host crash"
kind: design-packet
status: active
legend: CORE
source_issue: flyingrobots/graft#383
parent: docs/design/CORE_b1-echo-host.md
---

# B1' T7: recover occurrences after a host crash

Source issue: [flyingrobots/graft#383](https://github.com/flyingrobots/graft/issues/383)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md), task T7 (Table 8), sections Status of the inputs and Occurrence identity; builds on [T6](CORE_b1-t6-durable-occurrence.md)

## Hill

A native host started over a WAL that an earlier host left behind rebuilds its occurrence index before it reads a frame. Each recorded occurrence is `committed`, `refused`, or, when the WAL holds an acceptance with no decision (Echo's `AcceptedPending`), re-admitted and settled once. An occurrence whose outcome cannot be established is `indeterminate`. A WAL, manifest or package that cannot be read stops the host with a distinct refusal and leaves the files untouched; it never starts an empty history in its place. No part of Graft submits mutations yet.

## Acceptance criteria

- Kill before admission, after admission and after commit before the response: after restart `status` returns the original outcome or `indeterminate`, never a second effect.
- A pending submission is re-admitted at startup and settled once; the committed effect count equals the number of distinct committed occurrences.
- A corrupt WAL, a missing envelope or a torn record is refused at startup with exit code 4; the WAL files are byte-identical afterwards.
- A corrupt package is still refused (exit code 3).
- Recovery time per occurrence node is measured against the Table 1a budget of 65 microseconds per node. The single-tick occurrence model misses it (decision 7); this is a recorded finding, not a pass.

## Decisions

1. Recovery owner. Echo's `enable_runtime_wal` already replays the WAL, refuses missing envelope material and state deltas, and restores witnessed submissions. The host adds no WAL reader of its own. It reads the restored runtime: each witnessed submission's envelope is decoded with the generated vars decoder, and its outcome is read from `observe_intent_outcome`.
2. Re-admit, not report. A pending submission is admitted and ticked once at startup through the same `settle` path a live submission uses, so the result is `committed`, `refused` or `indeterminate`. Rejected alternative: leave it for the client to resubmit; the client cannot tell a lost submission from a pending one.
3. No duplicate effect. Re-admission uses the recovered submission id and envelope, so no second intent is written. A client resubmission of the same binding after restart hits the rebuilt index and returns the recorded stage; a different binding is `occurrence-conflict`. Recovery counts an effect only for committed occurrences in the restored state (the occurrence nodes), so the counter is a property of history, not of the process.
4. Binding comparison. The index keeps the binding key built from the recovered vars with the same function a live request uses, so a restarted host and a live host agree on `occurrence-conflict`.
5. Fail closed. Registration separates two refusals: package registration (exit 3) and WAL recovery or storage (exit 4). Both happen before any frame is read. Nothing in the host writes to the WAL directory on a refused recovery. A submission whose envelope does not decode, whose id repeats with a different binding, or whose vars name a different occurrence than another record, makes the whole recovery refuse.
6. Crash injection. The test-hooks build takes `--fault-crash <point>:<operation>` with points `before-admission`, `after-admission`, `after-commit`; the host aborts at that point. This is a deterministic seam: no test sleeps or races a signal. A torn tail is produced by truncating WAL bytes while the host is stopped.
7. Budget. Table 1a allows 65 microseconds per node of recovery (6.5 s at 100k nodes). Each occurrence applies in its own tick, so recovery replays one tick per occurrence. Measured on macOS (Apple silicon, release build, restart to the first `hello` answer, WAL built by sequential submissions): 2,000 occurrences recovered in 1.6 to 2.5 s (780 to 1,240 microseconds per node) and 8,000 in 6.7 to 8.4 s (840 to 1,040 microseconds per node); the cost is close to linear. Recovery of 100k single-tick occurrences is therefore extrapolated at roughly 80 to 100 s, more than ten times the Table 1a budget. That budget was measured on bulk ticks of 64-byte facts, which no host mutation produces yet. The packet records the miss rather than a pass: the 100k acceptance criterion needs a bulk-fact mutation, which is a follow-up outside T7. Decision: acceptance 3 of #383 moved to flyingrobots/graft#530 (blocked by #383) rather than being claimed here. The restart-time scan the host adds on top of Echo's recovery costs under a millisecond for 2,000 occurrences; the time is in Echo's WAL replay.

## Playback questions

- Does a status after a kill between commit and response return `committed`? Yes: the commit is in the WAL.
- Does a kill after admission leave an effect the client can double? No: restart settles the same submission id once.
- Does a corrupt WAL ever produce an empty history? No: the files are unchanged and the host exits 4.

## Non-goals

Ownership after daemon death and WAL lease exclusivity (T10), power-loss testing (Table 1a caveat), real structural mutations, retention of occurrence records (B6).
