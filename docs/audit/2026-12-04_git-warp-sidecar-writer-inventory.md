# git-warp sidecar writer inventory

Graft writes to its git-warp sidecars from exactly three places, and none of their output can be rebuilt from Git alone with the same meaning. The commit index comes closest: its file bytes come from the `HEAD` blob, but its `adds`, `changes` and `removes` edges compare against whatever symbol nodes that sidecar already holds for the file, including nodes local history wrote, not against the commit's Git parent, and its import resolution reads the staging area rather than the `HEAD` tree. Local history records runtime events and has no Git source at all. Sidecars are also kept per repository, worktree and writer, not per repository, so one repository can have many. This report answers flyingrobots/graft#311 for ADR 0001, section 9.1 and decision D4, and was written on 2026-12-04 against `origin/main` at `dfa29e93`.

## Contents

The report moves from method and evidence to interpretation and next actions.

- [Method](#method)
- [Where writes happen](#where-writes-happen)
- [What each writer records and whether it can be rebuilt](#what-each-writer-records-and-whether-it-can-be-rebuilt)
- [The writers share a namespace](#the-writers-share-a-namespace)
- [Where sidecars live](#where-sidecars-live)
- [Consequences for the migration](#consequences-for-the-migration)
- [Limits](#limits)
- [Next actions](#next-actions)

Interpretation is labelled as such wherever it appears.

## Method

The inventory reads source only; it does not open any user's sidecar. Every write to a git-warp graph goes through `patchGraph` in `src/warp/context.ts:26-32`, which wraps `WarpApp.patch`, so the writers are the callers of `patchGraph` plus every function that receives the `PatchBuilderV2` those callers create. Listing 1 shows the searches.

```bash
grep -rn "patchGraph(" src
grep -rnE "PatchBuilder|\.addNode\(|\.addEdge\(|\.setProperty\(|\.removeNode\(|\.removeEdge\(" src
grep -rn "semanticProvider" src
```

_Listing 1. Searches used for the inventory, run from the repository root at `dfa29e93`. The first finds every patch commit; the second finds every function that writes into a patch it was given; the third checks whether production code configures semantic enrichment._

Every write path in `src/` was found by these searches; tests were excluded except to confirm where the semantic provider is used.

## Where writes happen

Three call sites commit patches. Nine more functions write into the patch that `indexHead` opens, so they are part of that writer rather than separate ones. Table 1 lists them with their definitions.

| Writer | Commit site | Writes into its patch | Called from |
| --- | --- | --- | --- |
| Commit index | `src/warp/index-head.ts:588` (`indexHeadFile`) | `emitOutlineSyms` (`src/warp/index-head.ts:46`); `emitDirectoryChain` (`index-head.ts:91`); `emitStaleSemanticFactInvalidations` (`index-head.ts:391`); `emitAstNodes` (`src/warp/ast-emitter.ts:93`); `attachAstSnapshot` (`ast-emitter.ts:112`); `resolveImportEdges` (`src/warp/ast-import-resolver.ts:229`); `resolvePythonImportEdges` (`src/warp/python-import-resolver.ts:101`); `resolveQualifiedReferenceEdges` (`src/warp/qualified-reference-resolver.ts:251`); `emitSemanticFacts` (`src/warp/semantic-enrichment.ts:42`) | `src/mcp/monitor-tick-job.ts:126`, `src/mcp/tools/code-find.ts:71`, `src/mcp/tools/code-show.ts:33`, `src/cli/index-cmd.ts:72` |
| Full AST emitter | `src/warp/ast-emitter.ts:133` (`emitFullAst`) | `emitAstNodes` (`ast-emitter.ts:93`), `attachAstSnapshot` (`ast-emitter.ts:112`) | No production caller found |
| Local history | `src/mcp/persisted-local-history-graph.ts:169` (`commitAccumulator`) | `writeContinuityRecordToGraph` (`:446`), `writeCausalEventToGraph` (`:509`) | 13 call sites in `src/mcp/persisted-local-history.ts`: `:1021`, `:1046`, `:1110`, `:1154`, `:1174`, `:1208`, `:1246`, `:1250`, `:1369`, `:1433`, `:1460`, `:1492`, `:1520`. A workspace transition writes to two graphs: `:1110` to `input.previousGraph` and `:1154` to `input.currentGraph` |

_Table 1. Every git-warp write path at `dfa29e93`. ROADMAP's list of "six files" that "write structural history through `PatchBuilderV2`" names the resolvers and enrichment as writers, but they write only inside the commit index's patch; it omits local history, which is a separate writer._

The commit index and local history are the two writers that matter for migration; the full AST emitter has no production caller.

## What each writer records and whether it can be rebuilt

Each writer's output was compared against what Git can supply for the same commit. Table 2 classifies every kind of fact. "Reproducible" means a re-run from Git produces the same fact; "conditional" means it does only if a stated input is also recorded; "not reproducible" means Git cannot supply the input.

| Writer | Facts | Inputs | Classification | Evidence |
| --- | --- | --- | --- | --- |
| Commit index | `commit:{sha}` node: sha, message, author, email, date, timestamp | `git rev-parse HEAD`, commit metadata | Reproducible | `index-head.ts:167-172`, `:593-600` |
| Commit index | `commit:{sha}` `tick` property | git-warp's Lamport clock for that writer | Not reproducible: depends on the writer's patch history | `index-head.ts:589`, `:595` |
| Commit index | `file:` node, directory chain, outline symbols, AST nodes and AST snapshot | File bytes from `git show HEAD:<path>`, parser and grammar versions | Conditional: reproducible only under the same parser, grammar and extractor versions, which are not recorded | `index-head.ts:176-184`, `:533`, `:602-613`, `:631` |
| Commit index | Import, re-export and qualified-reference edges | The file's AST, and `knownFiles` from `git ls-files` | Conditional: `git ls-files` lists the staging area, not the `HEAD` tree, so a file staged or removed at index time changes resolution | `index-head.ts:174-175`, `:247-253`, `:614-626` |
| Commit index | `adds`, `changes` and `removes` edges from the commit to symbols, and removal of prior AST anchors and symbols | Every `sym:` node the sidecar holds for the file: those from its previous index of the file, which may be any earlier commit or none, and those local history created | Not reproducible from Git: they depend on indexing order and on local-history activity (see [The writers share a namespace](#the-writers-share-a-namespace)) | `index-head.ts:562-570`, `:609-611`, `:633-644` |
| Commit index | `calls` and type semantic edges | A `SemanticEnrichmentProvider` | Not written in production: a provider is used only when one is passed and explicit paths are given, and no production caller passes one; invalidation of prior facts still runs | `index-head.ts:163-165`; `semanticProvider` appears only in `index-head.ts` and `test/unit/warp/lsp-semantic-enrichment.test.ts` |
| Local history | Repository, worktree, session, strand, checkout-epoch, workspace-slice, workspace-overlay, staged-target, actor, evidence, footprint, region and event nodes; `file:` and `sym:` nodes in the commit index's namespace; and `follows`, `attributed_to`, `in_strand`, `captures_target`, `references_file`, `targets_file`, `targets_symbol` and related edges | Runtime events observed by the daemon and MCP server | Not reproducible: Git holds none of these inputs | `persisted-local-history-graph.ts:53-111`, `:200-590` |

_Table 2. Classification of every fact the writers record. Only the commit metadata is reproducible unconditionally; everything else needs recorded inputs that the current graph does not keep, or has no Git source at all._

The inventory's central finding, which is interpretation rather than measurement, is that "rebuild the commit index from Git" would not reproduce the existing index. It would produce a different index: one whose change edges follow Git parentage instead of the order in which files happened to be indexed, and whose resolution follows the `HEAD` tree instead of the staging area. That may be the better index, but under ADR 0001 decision D4 it is a reconstruction, not the original observation.

## The writers share a namespace

The commit index and local history are not independent: they write into the same node namespace whenever they share a sidecar. Local history creates `file:<path>` nodes and `sym:` nodes through the same `SymIdCodec.encode` the indexer uses (`src/mcp/persisted-local-history-graph.ts:104-111`), for footprint paths (`:359-361`) and staged-target symbols (`:560-565`). Its `sym:` nodes carry only a `name`, no `signature`. Local history gets its graph from the workspace binding's `getWarp` (`src/mcp/workspace-router-runtime.ts:253-258`). The commit index finds a file's prior symbols by matching that ID pattern (`src/warp/index-head.ts:332`), then emits `adds`, `changes` and `removes` edges against them and deletes any prior symbol the current outline lacks (`:633-644`). Table 3 shows the effects when both write to one sidecar.

| Local history wrote `sym:<path>:<name>`, and the next index of the file | Effect on the commit index | Effect on local history |
| --- | --- | --- |
| Finds the symbol in the outline, with a signature | A `changes` edge, because the prior node has no signature and the current one has (`index-head.ts:66-68`, `:636`) | Its node gains the indexer's properties |
| Finds the symbol in the outline, without a signature | No edge: both signatures are absent | Its node gains the indexer's properties |
| Does not find the symbol | A `removes` edge for a symbol the index never recorded | Its node is deleted, so its `targets_symbol` edge loses its target |

_Table 3. Interaction between the writers when they share a sidecar, traced by reading the code (not run). Whether a given pair shares a sidecar depends on their writer IDs (see [Where sidecars live](#where-sidecars-live))._

The two writers' outputs therefore have to be migrated together, or separated by node origin first; neither is clean on its own.

## Where sidecars live

Sidecar storage is keyed by repository, worktree and writer. `resolveWarpSidecarLocation` (`src/warp/sidecar.ts:322-347`) builds `<graph root>/<project>/<worktree>/<actor>/warp.git`, with the actor directory keyed by writer ID. Table 4 lists the writer IDs that production code creates.

| Writer ID | Built by | Used for |
| --- | --- | --- |
| `graft` | `DEFAULT_WARP_WRITER_ID` (`src/warp/writer-id.ts:3`) | Workspace bindings without their own writer ID (`src/mcp/workspace-router.ts:997`) |
| `graft_session_<digest>` | `buildSessionWarpWriterId` (`writer-id.ts:24`) | Per-session bindings (`src/mcp/server.ts:115`), and the CLI (`src/cli/warp-sidecar.ts:14`) |
| `graft_monitor_<digest>` | `buildMonitorWarpWriterId` (`writer-id.ts:28`) | The background monitor's indexing (`src/mcp/persistent-monitor-runtime.ts:350`) |

_Table 4. Writer IDs and their sidecars. Each ID gets its own bare repository, so one worktree accumulates one sidecar for the default writer, one for the monitor and one per session that wrote._

A repository's structural history is therefore split across many sidecars, each with its own indexing order and Lamport clock. ADR 0001 decision D7 calls for one authoritative logical history per registered repository, so migration has to decide how these sidecars map onto it.

## Consequences for the migration

The findings narrow one hedge in RFC 0001 and correct two assumptions in the migration plan. Table 5 states each and what follows.

| Assumption | Finding | Consequence |
| --- | --- | --- |
| The commit index is rebuildable from Git "only under the current observation profile (to be proved per writer)" (RFC 0001, Table 7, pending this inventory) | Only commit metadata is reproducible; change edges depend on indexing order, resolution on the staging area, and nothing records parser versions | Re-indexing produces reconstructed evidence under D4; any original index that is to be kept must be imported, and its lack of a recorded observation profile is a stated limit of the import |
| ROADMAP's six files that write structural history are the full list of writers | The resolvers and enrichment write inside the commit index's patch; local history is a separate writer ROADMAP omits | Gate B7 inventories two writers, the commit index and local history, plus the unused full AST emitter |
| One sidecar per repository | One sidecar per repository, worktree and writer ID | Migration maps many sidecars onto one history per registered repository; per-session and per-worktree content is a candidate for strands or retained observations (ADR 0001 sections 4 and 5) |

_Table 5. Consequences for gates B6 and B7 and decision D4. None changes the ADR's decisions; all of them narrow what "reconstructable" can mean._

Local history is the only data with no possible reconstruction, and it is also spread across per-session sidecars, so it is the part of the migration that most needs a provenance-preserving import.

## Limits

The inventory covers Graft's source at `dfa29e93`. Its references to ADR 0001 and RFC 0001 are to the documents on branch `docs/rfc-echo-substrate` (commit `665499ee`), which are not yet on `main`. Its limits are these:

- No user's sidecar was opened. Sidecars written by earlier Graft versions may contain facts from writers or properties that no longer exist, including semantic facts from a period when a provider was configured. Gate B7 must read real sidecars, not only source.
- The claim that no production caller passes a semantic provider rests on a text search for `semanticProvider`; a provider injected under another name would be missed.
- git-warp's own internal writes (checkpoints, indexes, Lamport bookkeeping) were not inventoried; they are git-warp's storage, not Graft's observations.

These limits bound the inventory to Graft's own write paths in current source.

## Next actions

The inventory feeds the migration work directly. These steps follow:

1. Treat Tables 2 and 3 as the classification input for flyingrobots/graft#230 and gate B7, which this inventory blocks.
2. Record the observation profile (parser, grammar, extractor and resolver versions, and the file-list source) on every new observation, as ADR 0001 section 6 requires, so that future indexes are reconstructable.
3. Decide, in the B6 and B7 design, how per-worktree and per-session sidecars map onto one repository history.
4. Before B7 starts, sample real sidecars from long-running installations to find facts written by earlier versions.

The commit index is reconstructable only as new evidence, and local history not at all, so the migration plan should import both rather than rebuild either.
