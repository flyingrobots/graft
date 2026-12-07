# Mutation-journal test flake under load (#502)

## Hill
`test/unit/mcp/mutation-journal.test.ts` passes under parallel load because no test
depends on wall-clock time to order journal writes.

## Cause
The "aborts a prepared operation that did not apply" test waited a fixed 20 ms
for the in-flight `execute` to write its `prepared` record, then reconciled.
Under load the prepare write had not landed, so reconcile saw nothing
(`aborted` empty) and the test ended while the pending `execute` was still
writing; `afterEach` removed the temp root under it, producing the lock-file
and journal-directory ENOENT errors. Reproduced 16 of 16 runs with 8 concurrent
vitest processes before the fix.

## Fix
The test's apply callback signals when it is entered. The journal writes the
`prepared` record before calling apply, so entry is a deterministic proof that
the prepare record is durable. The test awaits that signal instead of sleeping.

## Acceptance
- No bare timer in the test used to order journal state.
- The file passes repeatedly under 8-way parallel load.

## Non-goals
Other load timeouts (#352). The `delayMs` option of `casApply` is a simulated
slow apply inside concurrent-execution tests, not an ordering wait; the tests
assert outcomes that hold for any delay.
