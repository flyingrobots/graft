# G3.8 - Ephemeral fallback

Issue: flyingrobots/graft#128. Builds on G3.2 (`safeReadThroughOpenedRoot`),
G2.10 receipts and G10.7 outage kinds. Contract: "Failure behavior" in
`SURFACE_graft-managed-workspace-store.md` (daemon unavailable, incompatible
protocol, unwritable `GRAFT_HOME`).

## Hill

When the daemon, its protocol or its managed store is unavailable, a
current-state `safe_read` still works in-process under the same policy, and its
receipt says so: `runtime: "in-process-fallback"` with registry and cache
storage `none`. A history operation never falls back.

## Decisions

- `resolveFallback({ operation, failure, policyEquivalent })` is pure. It
  returns a frozen named-field decision: allowed, with `runtime` and
  `storage { registry, cache }`, or refused with a reason.
  - `operation` is `current-state` or `history`; history is refused
    (`history-requires-daemon`).
  - `failure` is `daemon-unavailable`, `protocol-incompatible` or
    `store-unwritable`.
  - `policyEquivalent: false` is refused (`not-policy-equivalent`).
  - Storage is always `registry: "none"`, `cache: "none"`: the fallback
    writes nothing, so it never claims `memory` it does not hold.
- `safeReadWithEphemeralFallback(deps, request, options, primary)` runs the
  daemon path (`primary`) first. A result that is not a recognized
  availability failure (including a refusal) is returned as the daemon gave it
  and never retried in-process. On `daemon-unavailable`, `protocol-incompatible`
  or `store-unwritable` it authorizes again, then reads in-process through the
  same `safeReadOpenedRoot` policy path as G3.2.
- The request is copied once as plain data (null prototype, `defineProperty`)
  and validated: only `credential`, `rootId`, `path`, `operationId`; unknown,
  inherited and non-string fields are rejected before anything runs. The
  caller's object is never read again.
- Authorization is checked before any refusal that reveals store state, and
  again after the read: a grant revoked while the read was in flight yields its
  refusal, not a result.
- The fallback receipt is issued by an issuer whose runtime is
  `in-process-fallback`, resolved as a scoped-directory workspace (no workspace
  is invented, no host path is carried), and projected into fresh named fields
  with `storage` added. `isEphemeralFallbackReceipt` is a strict guard.
- Read-only: the fallback touches no `.graft`, no registry and no cache, and
  needs none of them.

## Acceptance criteria

- Each availability failure yields a read whose receipt says
  `in-process-fallback` and storage `none`/`none`.
- History never falls back; a non-equivalent operation does not fall back.
- A daemon refusal or success is returned unchanged; no fallback read happens.
- An unauthorized or revoked caller is refused with no read and without
  learning which failure occurred.
- Revocation during the read refuses.
- Unknown, inherited and non-string request fields are rejected; an own
  `__proto__` key reaches validation and is rejected.
- No `.graft` appears in any granted root.

## Non-goals

Workspace-routed fallback (needs durable records), history fallback, MCP tool
wiring, outage detection, notice throttling (G10.7).
