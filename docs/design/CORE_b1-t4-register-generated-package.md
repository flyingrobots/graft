---
title: "B1' T4: register the generated package under the M03 scope"
kind: design-packet
status: draft
legend: CORE
source_issue: flyingrobots/graft#380
parent: docs/design/CORE_b1-echo-host.md
---

# B1' T4: register the generated package under the M03 scope

Source issue: [flyingrobots/graft#380](https://github.com/flyingrobots/graft/issues/380)
Parent packet: [B1': the Graft Echo host](CORE_b1-echo-host.md), task T4 (Table 8)

## Hill

The native host links Echo at the chosen pin `d1701c13`, installs a Wesley-generated package through `TrustedRuntimeHost::register_contract_package` at startup, and reports the package identity in `hello`. Two clean regenerations from the pinned inputs produce byte-identical output and the same artifact hash. This is the reproducibility evidence P0-A (flyingrobots/graft#306) still lacked.

## Acceptance criteria

- Two clean builds of the generator from the pinned Echo revision, run on the pinned schema, produce identical generated files and the same package identity; the committed `src/generated/` equals them.
- `hello` reports the registered package identity; a client that expects a different identity refuses `protocol-mismatch` (compatibility group).
- `native_rule_bootstrap` is enabled only so `register_contract_package` can install the generated package; no other host code touches Echo.
- A package whose identity does not verify is refused at startup: the host exits non-zero and emits no frame.

## Decisions

1. Pin. The host and the generator both use Echo `d1701c13135ee8eec577303408483317de3867d9c0`'s published revision `d1701c135ee8eec577303408483317de3867d9c0`, the pin P0-C measured and T3 already reports. Jim's `1aac89b8` is not used.
2. Package source. The pinned generator cannot lower `schemas/graft-structural-history.graphql` (`Duplicate non-repeatable directive '@wes_invariant'`), so the production structural schema cannot be installed at this pin. T4 installs a deliberately small host package, `native/graft-echo-host/schema/graft-host-package.graphql`, with one object type and no operations: the host serves no mutations (the issue's safe intermediate state). The structural schema's lowering failure is reported as a missing dependency for the task that installs real operations (T6).
3. Generation. `scripts/generate-echo-host-package.mjs` installs `echo-wesley-gen` with `cargo install --git ... --rev <pin> --locked` into a throwaway root and runs it with `--contract-host`. Every generated file starts with a header naming the Echo revision, the schema SHA-256 and the generator version. `--reproduce` does the generation twice from clean roots and target directories, compares them and compares the committed file; `--write` updates it.
4. Identity. The package identity is `<name>@<version>+<GENERATED_RUST_ARTIFACT_HASH>`, taken from the installed package and reported as `hello.package`.
5. Fail closed. Registration happens before any frame is read. Any Echo error exits non-zero with a diagnostic naming only the outcome. A `test-hooks` flag corrupts the artifact hash to show this.
6. Scope. `warp-core` is built with `native_rule_bootstrap` and `trusted_runtime`; Cargo cannot scope a feature to a call, so the scope lives in one module, `src/package.rs`, which is the only host file that imports Echo. The build check that enforces this mechanically is T5.

## Playback questions

- Is registration reproducible? The reproduction test regenerates twice from clean roots and gets the same bytes and identity.
- Does a corrupt package fail closed? The host refuses to start and prints no frame.
- Does a restart change identity? Two launches report the same package identity.

## Non-goals

The authorship build check (T5), mutations with occurrences (T6), a WAL (T6, T7) and the structural schema.
