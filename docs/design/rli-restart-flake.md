# Repo-local-init restart test flake (#531)

## Hill

The `restart` tests in `test/unit/mcp/repo-local-init.test.ts` pass under any
CPU load, with no polled wait.

## Cause

The tests start an `initialize` whose hook never settles (a simulated crash)
and then poll the filesystem with `setImmediate` for a fixed iteration count.
Under load the count runs out before the abandoned step reaches the hook
("condition not reached"). The test then fails, `afterEach` removes the
temporary root, and the still-running step hits `ENOENT` on `mkdir <tmp>/home`.

## Fix

The crash hook signals arrival through a promise before it hangs, so the test
awaits the exact point the service reached. No polling, no timing.

## Acceptance

- No `waitFor` or other polled wait in the file.
- 20 runs under parallel CPU load pass; the same loop failed before the fix.

## Non-goals

#502 and #352. No production change.
