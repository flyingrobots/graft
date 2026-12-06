---
title: "G11.1 converter sandbox interface"
---

# G11.1 converter sandbox interface

Source: roadmap slice G11.1 in
[SURFACE_graft-managed-workspace-store-roadmap.md](./SURFACE_graft-managed-workspace-store-roadmap.md),
issue flyingrobots/graft#187.
Legend: SURFACE

## Hill

Graft can run an external document converter on untrusted document bytes
with no network, no subprocesses, writes confined to a private scratch
directory, a fixed sanitized environment, and enforced time, output and memory
limits. Where the platform cannot provide a guarantee, the sandbox refuses
before starting the converter. Documents carrying recognizable active content
are refused before conversion.

This slice is internal-only. No public tool, CLI command or converter (such as
`pdftotext`) ships with it; G11.2 adds the first converter.

## Interface

- Port: `src/ports/converter-sandbox.ts` defines `ConverterSandbox`,
  `ConverterRunRequest`, `ConverterLimits`, the `ConverterRunResult` tagged
  union (`completed`, `refused`, `limit_exceeded`, `failed`) and
  `SandboxGuarantees`.
- Screen: `src/policy/pdf-active-content.ts` finds PDF active-content names.
- Adapter: `src/adapters/darwin-converter-sandbox.ts` implements the port on
  macOS.

The converter receives the document on standard input and writes its result to
standard output. It runs with an empty private scratch directory as its working
directory and never receives a workspace path.

## Per-platform guarantees

| Guarantee | macOS (`darwin`) | Other platforms |
| --- | --- | --- |
| No network | Kernel sandbox profile (`sandbox-exec`, `deny network*`) | Refused: `unsupported_platform` |
| No subprocesses | Kernel sandbox profile (`deny process-fork`) | Refused |
| Exec | Kernel sandbox profile: `deny process-exec` except the converter executable (as given and resolved) | Refused |
| System IPC | Kernel sandbox profile: `deny mach-lookup` | Refused |
| Signals | Kernel sandbox profile: `deny signal`, then `allow signal (target self)`. `(deny signal (target others))` alone was observed not to deny signals to the parent, so it is not used | Refused |
| POSIX IPC | Kernel sandbox profile: `deny ipc-posix*` (shared memory and semaphores) | Refused |
| File writes | Kernel sandbox profile: only the scratch directory and `/dev/null` | Refused |
| Environment | Fixed: `PATH=/usr/bin:/bin`, `LC_ALL=C`, `HOME` and `TMPDIR` set to the scratch directory; nothing inherited | Refused |
| Time | Supervisor kills the process at the deadline | Refused |
| Output | Supervisor kills the process when standard output exceeds the cap; standard error is truncated | Refused |
| Memory | Supervisor samples resident memory with `ps` and kills on breach. This is sampled, not a kernel limit: a fast spike between samples can exceed the cap. Reported as `sampled-rss` | Refused |
| File reads | Restricted by G11.1a: data reads only from scratch, install roots and a system allowlist; see [SURFACE_g11-1a-converter-read-restriction.md](./SURFACE_g11-1a-converter-read-restriction.md) | Refused |

The profile starts from `(allow default)` and denies the operations above.
It is not deny-by-default: operations it does not name, such as file reads,
sysctl reads and signals to the converter's own process, stay allowed. A
deny-by-default profile needs a per-converter allowlist of the libraries and
system files each converter reads, which belongs with the first real
converter (G11.2) and the read-restriction work. Because exec is limited to
the converter, a converter that is a shell wrapper (for example macOS
`/bin/sh`, which execs another shell) does not run; converters must be
native binaries invoked as their real executable; `#!` scripts are denied.

macOS ignores `RLIMIT_AS` (`ulimit -v` fails with `Invalid argument`), so a
kernel memory limit is not available there; the result reports the sampled
mechanism and its interval. Linux support needs a network namespace or seccomp
mechanism that this slice does not build; it refuses rather than running
without network isolation.

`sandbox-exec` is deprecated by Apple but still ships and enforces profiles.
If it is missing, the sandbox refuses with `unsupported_platform`.

## Active-content refusal

Before conversion, PDF bytes are screened for `/JavaScript`, `/JS`, `/Launch`,
`/EmbeddedFile`, `/EmbeddedFiles`, `/RichMedia`, `/XFA`, `/OpenAction`, `/AA`,
`/SubmitForm` and `/ImportData`, after decoding `#xx` name escapes. A match
refuses the request with `active_content` and lists the names found.

The screen reads only uncompressed bytes. Names inside compressed object
streams are not seen. The sandbox, not the screen, is the guarantee that
active content cannot reach the network or start processes; the screen is
defense in depth and a clear refusal for the common case.

## Acceptance criteria

- A permitted converter's standard output is returned with the guarantees
  that applied.
- A converter cannot connect to a listening local TCP port.
- A converter cannot start a subprocess.
- A converter cannot exec another program.
- A converter cannot look up system (Mach) services.
- A converter cannot signal any process but itself.
- A converter cannot open POSIX shared memory or semaphores.
- A converter cannot write outside its scratch directory.
- A converter sees only the fixed environment.
- Time, output and memory breaches end the run as `limit_exceeded` with the
  breached limit named.
- PDFs with active-content names, including escaped names, are refused before
  any process starts.
- Unsupported platforms, unsupported source formats and invalid requests are
  refused.
- Concurrent runs use separate scratch directories.

## Non-goals

- PDF-to-text conversion (G11.2), page provenance (G11.3), artifact envelopes
  (G11.4) and caching (G11.5).
- Restricting converter file reads (landed later in G11.1a).
- Linux or Windows sandbox implementations.
- Parsing compressed PDF object streams.

## Playback questions

- Does every guarantee the result reports correspond to an enforcement
  mechanism that ran?
- Does any platform run a converter without network isolation?
