# Graft

Un governatore di contesto per gli agenti di codifica. Graft applica una politica di lettura in modo che gli agenti consumino la vista strutturalmente corretta più piccola della codebase invece di riversare file grezzi nella loro finestra di contesto.

[![npm version](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Demo di Graft](./docs/assets/graft.svg)

---

## TL;DR — Operativo in 30 Secondi

**Cos'è**: Graft si colloca tra il tuo agente di codifica AI e il file system. Invece di riversare interi file nella finestra di contesto, restituisce la vista minima strutturalmente corretta: contenuto completo per i file piccoli, outline derivati dall'AST per quelli grandi e rifiuti categorici per segreti e binari. Le risposte degli strumenti portano ricevute in modo che gli agenti sappiano esattamente quanto contesto hanno consumato.

**Perché vuoi averlo**: Gli agenti che leggono i file in modo ingenuo riempiono la loro finestra di contesto con lockfile, output minificato e moduli da 2.000 righe di cui servivano solo 10 righe. Graft risolve questo problema automaticamente.

```bash
# Installa ed esegui il bootstrap del tuo repository
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# Avvia il server (MCP su stdio — punta il tuo agente qui)
npx @flyingrobots/graft serve

# Oppure prova una lettura governata dalla CLI adesso
npx @flyingrobots/graft read safe src/app.ts
```

È tutto. `init` crea `.graftignore`, aggiunge le linee guida di lettura per gli agenti e scrive la configurazione del client richiesta dai flag che passi. `serve` inizia ad ascoltare su stdio. Il tuo agente chiama `safe_read` invece di leggere i file direttamente, e Graft gestisce il resto.

---

## Il Problema

Gli agenti di codifica AI leggono i file come farebbe uno sviluppatore del primo anno: prendono tutto, ogni singola volta. Un modulo da 2.000 righe va direttamente nella finestra di contesto. Lo stesso vale per il lockfile, l'output compilato e il `.env`.

Le finestre di contesto sono finite. Una volta piene, l'agente inizia a dimenticare ciò che ha già letto. Le prestazioni peggiorano. Le allucinazioni aumentano. Sprechi token in rumore.

Graft si posiziona tra l'agente e il file system e applica una semplice regola: **restituire la vista minima strutturalmente corretta**.

- File piccolo? Contenuto completo.
- File grande? Un outline strutturale — nomi delle funzioni, firme, intervalli di riga. L'agente può approfondire con una lettura a intervallo se ha bisogno del corpo di una funzione specifica.
- Binario, segreto o lockfile? Rifiuto categorico con codice di motivazione leggibile dalla macchina e alternativa suggerita.

Le risposte degli strumenti riportano ricevute: byte consumati, byte risparmiati, profondità della sessione, decisione di policy. Gli agenti possono autoregolarsi. Gli operatori possono effettuare audit.

---

## Perché Graft?

- **Outline basati sul parser.** Gli outline provengono dagli AST di Tree-Sitter, non da una scansione euristica delle righe. Firme di funzione, gerarchie di classi e tabelle di salto sono strutturalmente accurate per JavaScript, TypeScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML, Markdown e altri.

- **Contratti leggibili dalla macchina.** Le risposte degli strumenti riportano metadati `_schema` versionati e ricevute decisionali. Gli agenti ragionano sui risultati senza dover estrarli dalla prosa. Le ricevute accumulano statistiche di sessione cumulative in modo che gli agenti sappiano quando stanno bruciando il budget.

- **Memoria strutturale attraverso la storia Git.** WARP (Structural Worldline Memory) è l'attuale strato di storia strutturale basato su git-warp. Interroga cosa è cambiato strutturalmente — quali simboli sono stati aggiunti, rimossi o rinominati — senza riversare il codice sorgente nel contesto dell'agente. Graft sta convergendo su un confine `StructuralReadingPort` affinché Echo possa diventare il substrato primario della storia causale dopo che è stata dimostrata la parità.

- **Governance della sessione.** Il `GovernorTracker` monitora gli antipattern: cicli di strumenti incontrollati, letture grandi a sessione inoltrata, thrashing tra edit e bash. I segnali di pericolo appaiono nelle ricevute in modo che agenti e operatori possano agire prima che il contesto sia esaurito.

- **Daemon di livello industriale.** Un runtime locale che gira con lo stesso utente gestisce l'autorizzazione multi-repo, i monitor persistenti e i pool di worker condivisi. I contesti WARP restano caldi all'interno delle loro esatte corsie di repository, worktree e attore, mentre i repository sidecar bare mantengono il grafo di lavoro di un agente fuori sia dal repository sorgente che dalla corsia di ogni altro agente.

---

## Tre Punti di Ingresso Ufficiali

Graft espone le capacità attraverso tre punti di ingresso ufficiali del prodotto: CLI, MCP e API. MCP ha due runtime: stdio locale al repo per un singolo checkout e stdio basato su daemon per sessioni multi-repo.

### 1. CLI — Flussi di Lavoro Operatore e Debugging

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

Ogni processo CLI stampa l'output e termina, il che rende prevedibile lo scripting. I comandi che utilizzano la storia strutturale WARP persistono il loro grafo in un sidecar CLI privato stabile, in modo che le invocazioni successive possano riutilizzare quella storia senza scrivere nel repository sorgente. Questa stabilità significa una corsia operatore per worktree: processi CLI one-shot separati nello stesso worktree la condividono intenzionalmente. Gli agenti paralleli che necessitano di storie di lavoro isolate dovrebbero usare sessioni MCP separate.

### 2. MCP — Sessioni dell'Agente

#### Stdio Locale del Repository

Il percorso più semplice per il lavoro di agente su repository singolo. Il checkout corrente è l'autorità. Non serve alcun binding del workspace.

```bash
npx @flyingrobots/graft serve
```

Indirizza il tuo client MCP a questo processo. Graft parla JSON-RPC su stdin/stdout. Lo stesso binario rileva automaticamente uno stdio non TTY ed entra in modalità serve, quindi `npx @flyingrobots/graft` senza argomenti funziona come server MCP quando è collegato tramite pipe.

#### Stdio Basato su Daemon

Un runtime persistente che gira con lo stesso utente per il lavoro di agente a lunga esecuzione o multi-repo. I contesti WARP per l'esatta combinazione repository/worktree/attore rimangono caldi all'interno del daemon, e i monitor persistenti possono mantenere aggiornata la storia strutturale senza memorizzare ref o oggetti WARP nel repository sorgente.

```bash
# Avvia il daemon esplicitamente
npx @flyingrobots/graft daemon

# Oppure lascia che il bridge stdio avvii automaticamente il daemon o vi si colleghi
npx @flyingrobots/graft serve --runtime daemon
```

Le sessioni daemon partono senza binding. Il flusso agente più breve è:

1. Chiama uno strumento di repository instradato come `safe_read` con un `cwd` esplicito ovunque all'interno del worktree Git di destinazione.
2. Graft risolve e apre il worktree canonico che lo contiene con il profilo di capacità predefinito del daemon, quindi esegue la chiamata senza cambiare il binding del workspace attivo.
3. Chiama opzionalmente `workspace_list_opened` per ispezionare i worktree aperti.

Quando diversi agenti condividono una singola sessione MCP basata su daemon, gli strumenti di repository possono portare con sé un proprio instradamento esplicito: passa `cwd` a `safe_read`, `file_outline`, `read_range`, `changed_since`, `graft_diff`, `graft_since`, `graft_map`, `code_show`, `code_find` o `code_refs` per aprire e risolvere quella chiamata rispetto al worktree richiesto senza cambiare il workspace attivo. Se `cwd` manca, si usa comunque il binding attivo, quindi una sessione senza binding ha bisogno di un instradamento esplicito oppure di un open/bind esplicito preliminare.

Usa `workspace_open` quando vuoi attivare un worktree o configurarne le capacità. Per un controllo di livello più basso sul control plane, usa `workspace_authorize` seguito da `workspace_bind`.

La persistenza WARP è stato privato del sidecar, non stato del repository sorgente. Per impostazione predefinita, Graft crea repository bare sotto
`~/.graft/graphs/<project>/<worktree>/<actor>/warp.git`, o sotto
`$GRAFT_ROOT_PATH/graphs` quando quella variabile è impostata. I nomi leggibili dei percorsi riportano suffissi di identità, e worktree e sessioni MCP separati ricevono store di grafi distinti. Gli override avanzati di `graphRoot` falliscono in modo chiuso (fail closed) quando sono vuoti, aliasati tramite symlink o sovrapposti al worktree sorgente o alla directory Git comune.

Vedi [docs/SETUP.md](./docs/SETUP.md) per il bootstrap specifico di ciascun client e la configurazione del control plane del daemon.

### 3. API — Integrazione In-Processo

Integra Graft direttamente quando vuoi letture strutturali o dati sintattici senza avviare un sottoprocesso o passare attraverso il trasporto MCP.

**Letture repo governate** (stessa applicazione delle policy di MCP, nessuna ricevuta):

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**Chiamate agli strumenti in-process con ricevute** (comportamento MCP completo, nessun sottoprocesso):

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**Evidenziazione sintattica nativa dell'editor** (Tree-Sitter WASM, nessun I/O, consapevole del viewport):

```ts
import { createProjectionBundle, ensureParserReady } from "@flyingrobots/graft";

await ensureParserReady();

const bundle = createProjectionBundle("src/app.tsx", liveEditorText, {
  basis: { kind: "editor_head", headId: "head-42", tick: 17 },
  viewport: {
    start: { row: 0, column: 0 },
    end: { row: 80, column: 0 },
  },
});
// bundle.syntax.spans — intervalli di evidenziazione solo per il viewport visibile
```

`createProjectionBundle` gestisce il ciclo di vita del buffer WASM internamente. Usa `createStructuredBuffer` direttamente se hai bisogno di mantenere un buffer tra più operazioni e gestire `dispose()` in autonomia.

**Bridge di proiezione Edict** (buffer `.edict` non salvato verso sintassi/Core/IR target):

```ts
import {
  createEdictCliProjectionProvider,
  createProjectionProviderRegistry,
  createStructuredBuffer,
} from "@flyingrobots/graft";
import { nodeProcessRunner } from "./your-process-runner.js";

const edictProjector = createEdictCliProjectionProvider({
  processRunner: nodeProcessRunner,
  cwd: process.cwd(),
  target: {
    coordinate: "echo.dpo@1",
    profileDigest: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    irDomain: "echo.span-ir/v1",
  },
});

const projectionRegistry = createProjectionProviderRegistry().register({
  language: "edict",
  extensions: [".edict"],
  provider: { kind: "edict", provider: edictProjector },
});

const buffer = createStructuredBuffer("demo.edict", liveEditorText, {
  basis: { kind: "editor_head", headId: "head-42", tick: 18 },
  projectionRegistry,
});

const syntax = buffer.syntaxSpans();
const edict = buffer.edictProjection();
// edict?.core e edict?.targetIr preservano lo stato reale di ogni slot: disponibile/bloccato/fallito.
```

Questo bridge invoca la CLI di proiezione di Edict tramite JSONL su stdin. Non esegue Echo, non accetta bundle e non richiede che il buffer dell'editor esista su disco.
Gli host possono passare `language: "edict"` con un registro per buffer sintetici non salvati, come le schede dell'editor senza titolo. L'iniezione diretta di `edictProjector` rimane supportata per gli host a linguaggio singolo.

---

## Avvio Rapido

```bash
# 1. Bootstrap del repository: crea .graftignore, inserisce le istruzioni per gli agenti
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Avvia il server (MCP stdio locale al repo)
npx @flyingrobots/graft serve
```

## Contribuire con visibilità pubblica

Per bug, richieste di capacità e idee, inizia da
[GitHub Issues](https://github.com/flyingrobots/graft/issues).
Quella coda è la vista pubblica per le priorità e la discussione. L'esecuzione interna e il rigore di progettazione restano in
`docs/method/backlog/` e `docs/design/`, quindi i dettagli rimangono deterministici per i contributori.

---

## Documentazione

| Documento | Cosa copre |
|----------|---------------|
| [Technical Teardown](./docs/TECHNICAL_TEARDOWN.md) | Approfondimento completo, da zero a esperto: punti di ingresso, golden path, schemi dati, motore di policy, WARP, governance della sessione, compromessi |
| [Guida](./GUIDE.md) | Orientamento, il percorso veloce e l'avvio dell'agente |
| [Guida all'installazione](./docs/SETUP.md) | Configurazione MCP specifica del client, apertura del workspace alla prima chiamata e configurazione del control plane del daemon |
| [Guida avanzata](./ADVANCED_GUIDE.md) | Funzionamento interno della pipeline, worldline e meccanismi del daemon |
| [Architettura](./ARCHITECTURE.md) | Riferimento strutturale autorevole: Porte, Adapter, WARP |
| [Contratto API pubblico](./docs/public-api.md) | Superficie di importazione radice Semver pubblica e politica di stabilità |
| [Matrice capacità tre superfici](./docs/three-surface-capability-matrix.md) | Baseline delle funzionalità API / CLI / MCP e parità tra le superfici |
| [Topologia repository](./docs/repo-topology.md) | Dove sono API, CLI, MCP e core nell'albero sorgente |
| [Modello sicurezza](./docs/strategy/security-model.md) | Confini di fiducia del daemon dello stesso utente, autorizzazione e osservabilità |
| [Provenienza causale](./docs/strategy/causal-provenance.md) | Sessioni di trasporto, spazi di lavoro causali, strand e fedeltà dei passaggi di consegne |
| [Stella Polare](./NORTHSTAR.md) | Posizionamento dello stack a lungo termine e direzione orientata a Continuum |
| [Visione](./docs/VISION.md) | Principi fondamentali e missione consapevole della provenienza |
| [Metodo](./METHOD.md) | Dottrina di lavoro del repository e ciclo delle iterazioni |
| [Visibilità delle issue e mappatura del backlog](./docs/github-issues-mirroring.md) | Triage pubblico delle issue e sincronizzazione del backlog interno |

---

Costruito con precisione da [FLYING ROBOTS](https://github.com/flyingrobots)
