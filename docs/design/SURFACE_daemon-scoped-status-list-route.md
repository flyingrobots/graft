# Scoped status and list through the daemon route

Issue: flyingrobots/graft#493. Builds on G2.9
(`SURFACE_g2-9-scoped-control-plane-disclosure.md`), which defined
`ControlPlaneDisclosure` with no production caller.

## Hill

A caller reaches scoped control-plane `status` and `list` through the daemon's
real entry point (`startDaemonServer`, over its restricted socket), gets
authorized detail when the live grant covers it, a distinct refusal otherwise,
and a narrowed grant never learns a parent root.

## Decisions

- New route module `src/mcp/daemon-disclosure-route.ts`, mounted by
  `startDaemonServer` ahead of the MCP session host, in the same position and
  style as the read-only inspection route.
- Endpoints: `POST /control/v1/status` (body `{"kind","id"}`) and
  `POST /control/v1/list` (empty body). The credential travels only in
  `Authorization: Bearer <credential>`, never in a URL or the body, so it is
  not logged with request lines.
- The route is mounted only when the host supplies a `ControlPlaneDisclosure`
  (`StartDaemonServerOptions.scopedControlPlane`). The daemon has no production
  grant issuer yet, so it does not invent one; without the option no
  `/control/` path is handled and every existing behavior is unchanged
  (the issue's safe intermediate state).
- Bodies are bounded (4 KiB), read to completion, parsed once with
  `JSON.parse` into fresh plain data, and handed to the disclosure service
  which validates exact keys. The route never re-reads or stringifies a caller
  object. Authentication runs inside the synchronous service call after the
  body is complete, so no await separates a guard from its use.
- Responses are fresh named-field projections of the service result, checked
  by `assertDisclosureShape` first. A result that fails the shape check is
  replaced by a generic `500 {"ok":false,"reason":"internal"}`; nothing from it
  is echoed.
- Status mapping: authentication refusals (`unknown`, `expired`, `revoked`)
  `401`; `not-granted` `403` (unknown and ungranted stay identical, as in
  G2.9); `invalid-request` `400`; success `200`. A missing or malformed
  Authorization header is `401` with reason `unknown`, the same as a bad
  credential. Unsupported method `405`, unknown `/control/` path `404`, query
  string or oversize body `400`/`413`.
- Body limit: 4096 bytes, counted on the bytes actually read whatever the
  framing (Content-Length or chunked). An oversize body is drained unbuffered
  and answered `413` when the request ends, so a well-behaved client sees the
  refusal instead of a broken pipe. Draining has a 1 MiB allowance beyond the
  limit; a client still sending past it is disconnected, which bounds the
  work a hostile sender can force. The route timeout bounds slow senders.
- The disclosure service is read-only; the route adds no store writes.

## Acceptance criteria

- Through a real daemon on its socket, a view-scoped grant gets view status
  with `root: null` and no parent root anywhere in the bytes; a lister gets
  only covered `{kind,id}` entries.
- The same caller gets `403 not-granted` for the parent workspace and sibling
  views, and a revoked grant gets `401 revoked` immediately.
- Without `scopedControlPlane`, `/control/v1/*` is not served by the daemon
  and the MCP and inspection routes behave as before.
- Malformed JSON, unknown fields, an own `__proto__` key, oversize bodies and
  wrong methods are refused without touching the service result shape.

## Non-goals

Grant issuance, persistence of the directory, MCP tool wiring, object-only
receipts and path admission (they stay with the router capabilities that own
them), changes to authorization semantics or review records.

## Playback

Can a narrowed caller learn the parent root or a hidden count from any status,
header or body? Does a daemon started without the option expose anything new?
