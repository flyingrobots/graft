# G2.2 - Resource-scoped capabilities

Issue: flyingrobots/graft#112. Contract: "Resource-scoped control plane" in
`SURFACE_graft-managed-workspace-store.md`; roadmap row G2.2. Builds on the G2.1
session grants in `src/daemon/session-auth.ts`.

## Hill

A session grant can carry control-plane capabilities, each naming exact
resources. A request is authorized only when an authenticated, live grant holds
a capability that names every resource the request touches. Knowing a
workspace, view or binding ID grants nothing. Everything not proven fails closed.

## Decisions

- Six capabilities, each with a fixed set of actions and allowed resource kinds:

  | Capability | Actions | Resource kinds |
  |---|---|---|
  | `workspace-read` | `status`, `explain` | `workspace`, `view`, `history-binding` |
  | `workspace-manage-cache` | `clear`, `prune` | `view` |
  | `workspace-manage-history` | `pause`, `resume`, `purge`, `relink`, `forget` | `history-binding`, `workspace` |
  | `workspace-mutate-target` | `mutate` | `workspace` |
  | `registry-list` | `list` | `workspace` |
  | `registry-admin` | all actions of all capabilities | `registry` |

- A resource is `{kind, id}`. A selector is `{kind, ids}`: exact string
  equality, no wildcards, no prefix match, no containment between kinds. A
  grant on a `history-binding` says nothing about its parent `workspace`, so a
  docs-only binding grant cannot discover or disclose the parent repository.
- `registry-admin` carries selector `{kind: "registry"}` and is the only
  capability that covers registry-wide operations (a request on resource
  `{kind: "registry"}`, such as prune with no workspace selector).
- A request is `{capability, action, resources}`. Every resource must be
  covered by one selector of the named capability, with the action listed in
  that grant. Relink therefore names both old and new bindings and needs both.
  An empty resource list is refused.
- Target mutation is additive: `authorizeAll` requires every request in a list
  to pass, so a repo-local mutation sends the `workspace-manage-history` request
  and the `workspace-mutate-target` request together.
- Whole-workspace forget is `workspace-manage-history` + `forget` on a
  `workspace` resource, or `registry-admin`. Holding bindings is not enough.
- Authorization authenticates the presented credential first (G2.1): unknown,
  expired and revoked credentials are refused, and capabilities die with the
  grant. Capabilities are attached to a grant ID by the daemon; a caller
  cannot attach its own. Decisions return the opaque grant ID, never a secret.
- Capability definitions are validated on attach and rejected whole if
  malformed (unknown capability, action not offered by it, kind not allowed,
  empty or non-string IDs, extra keys). A rejected definition attaches nothing.
- `visibleResources` filters a list of resources to those a `registry-list`
  selector or `registry-admin` exposes, so a narrow session cannot enumerate
  unrelated workspaces. Redacted status (G2.9) builds on it later.

## Acceptance criteria

- Each capability authorizes its listed actions on its exact resources and
  nothing else (other IDs, other kinds, other actions, other capabilities).
- A view or binding grant never authorizes its parent workspace.
- Knowing IDs without a valid credential is refused; revoked grants lose
  capabilities immediately.
- Relink needs both bindings; registry-wide prune needs `registry-admin`.
- Malformed capability definitions are rejected and attach nothing.

## Non-goals

Receipts (G2.10), durable capabilities (G6.7), workspace views (G2.8), redacted
status/list wiring into MCP tools (G2.9), object-handle receipts and path
traversal (G2.5, G2.6, G2.7; the exit-gate lines on them are owned by those
slices). Capabilities are in memory with the grant, so there is no restart
state in this slice; the synchronous check has no await between authenticate
and decision, so there is no concurrency window beyond G2.1's revoke.
