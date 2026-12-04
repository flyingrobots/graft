# Graft
Een contextregulator voor coding agents. Graft handhaaft een leesbeleid, waardoor agenten de kleinst mogelijke, structureel correcte weergave van een codebase consumeren in plaats van ruwe bestanden te dumpen in hun contextvenster.

[![npm versie](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Graft demo](./docs/assets/graft.svg)

---

## TL;DR — Aan de slag in 30 seconden

**Wat het is**: Graft bevindt zich tussen uw AI-coding agent en het bestandssysteem. In plaats van volledige bestanden in het contextvenster te dumpen, retourneert Graft de minimale structureel correcte weergave — volledige inhoud voor kleine bestanden, een van de AST afgeleide outline voor grote, en harde weigeringen voor geheimen en binaire bestanden. Tool-antwoorden bevatten ontvangstbewijzen, zodat agenten precies weten hoeveel context ze hebben geconsumeerd.

**Waarom u het wilt**: Agenten die bestanden naïef lezen, vullen hun contextvenster met lockfiles, geminificeerde output en modules van 2000 regels waarvan ze maar 10 regels nodig hadden. Graft herstelt dit automatisch.

```bash
# Installeer en bootstrap uw repository
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# Start de server (MCP via stdio — verwijs uw agent hiernaar)
npx @flyingrobots/graft serve

# Of probeer nu meteen een beheerste leesbewerking vanaf de CLI
npx @flyingrobots/graft read safe src/app.ts
```

Dat is alles. `init` maakt `.graftignore` aan, voegt leesrichtlijnen voor agents toe en schrijft de clientconfiguratie die u met de meegegeven flags opvraagt. `serve` begint te luisteren op stdio. Uw agent roept `safe_read` aan in plaats van bestanden direct te lezen, en Graft regelt de rest.

---

## Het probleem
AI-coding agents lezen bestanden zoals een beginnende ontwikkelaar: ze pakken elke keer het hele bestand. Een module van 2000 regels gaat rechtstreeks naar het contextvenster. Ook de lockfile, de gecompileerde output en het `.env`-bestand.

Contextvensters zijn eindig. Zodra ze vol zijn, begint de agent te vergeten wat hij al gelezen heeft. Prestaties nemen af. Hallucinaties nemen toe. U verspilt tokens aan ruis.

Graft bevindt zich tussen de agent en het bestandssysteem en dwingt één eenvoudige regel af: **retourneer de minimale structureel correcte weergave**.

- Klein bestand? Volledige inhoud.
- Groot bestand? Een structurele outline — functienamen, signaturen, regelbereiken. De agent kan met een range-read verder inzoomen als hij een specifieke functiebody nodig heeft.
- Binair bestand, secret of lockfile? Harde weigering met een machineleesbare redencode en een voorgesteld alternatief.

Tool-antwoorden bevatten ontvangstbewijzen: verbruikte bytes, vermeden bytes, sessiediepte, beleidsbeslissing. Agenten kunnen zichzelf reguleren. Operators kunnen auditeren.

---

## Waarom Graft?

- **Parser-gebaseerde outlines.** Outlines komen voort uit Tree-Sitter-ASTs, niet uit heuristische regelscans. Functiesignaturen, klassehiërarchieën en jumptabellen zijn structureel accuraat voor JavaScript, TypeScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML, Markdown en meer.
- **Machineleesbare contracten.** Tool-antwoorden bevatten geversioneerde `_schema`-metadata en beslissingsontvangstbewijzen. Agenten redeneren over uitkomsten zonder proza te hoeven parsen. Ontvangstbewijzen accumuleren cumulatieve sessiestatistieken, zodat agenten weten wanneer ze hun budget opbranden.
- **Structureel geheugen door Git geschiedenis.** WARP (Structural Worldline Memory) is de huidige, op git-warp gebaseerde laag voor structurele geschiedenis. Vraag op wat er structureel is veranderd — welke symbolen zijn toegevoegd, verwijderd of hernoemd — zonder broncode in de agentcontext te dumpen. Graft convergeert naar een `StructuralReadingPort`-grens zodat Echo het primaire substraat voor causale geschiedenis kan worden zodra pariteit bewezen is.
- **Sessiebeheer.** De `GovernorTracker` houdt anti-patronen in de gaten: op hol geslagen toollussen, grote leesacties laat in de sessie, edit/bash-thrashing. Tripwire-signalen verschijnen in ontvangstbewijzen, zodat agenten en operators kunnen handelen voordat de context uitgeput is.
- **Daemon van industriële kwaliteit.** Een lokale runtime onder hetzelfde gebruikersaccount beheert multi-repo-autorisatie, persistente monitors en gedeelde workerpools. WARP-contexten blijven warm binnen hun exacte repository-, worktree- en actor-lanes, terwijl bare sidecar-repositories de werkgraaf van een agent gescheiden houden van zowel de bronrepository als de lane van elke andere agent.

---

## Drie officiële toegangspunten
Graft biedt zijn mogelijkheden aan via drie officiële producttoegangspunten: CLI, MCP en API. MCP heeft twee runtimes: repo-local stdio voor een enkele checkout en daemon-backed stdio voor multi-repo sessies.

### 1. CLI — Operator en Debugging Workflows
```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

Elk CLI-proces print zijn output en stopt, wat scripting voorspelbaar houdt. Commando's die de structurele WARP-geschiedenis gebruiken, persisteren hun graaf in een stabiele, privé CLI-sidecar, zodat latere aanroepen die geschiedenis opnieuw kunnen gebruiken zonder naar de bronrepository te schrijven. Die stabiliteit betekent één operator-lane per worktree: aparte eenmalige CLI-processen in dezelfde worktree delen die bewust. Parallelle agenten die geïsoleerde werkende geschiedenissen nodig hebben, moeten aparte MCP-sessies gebruiken.

### 2. MCP — Agent Sessies

#### Repo-Local Stdio
De eenvoudigste weg voor agentwerk in één repository. De huidige checkout is de autoriteit. Geen werkruimtebinding vereist.

```bash
npx @flyingrobots/graft serve
```

Verwijs uw MCP-client naar dit proces. Graft spreekt JSON-RPC via stdin/stdout. Dezelfde binary detecteert automatisch non-TTY-stdio en schakelt over naar serve-modus — dus `npx @flyingrobots/graft` zonder argumenten werkt als MCP-server wanneer het via een pipe wordt aangeroepen.

#### Daemon-Backed Stdio
Een persistente runtime onder hetzelfde gebruikersaccount voor langlopend of multi-repo agentwerk. WARP-contexten voor exacte repository/worktree/actor-combinaties blijven warm binnen de daemon, en persistente monitoren kunnen structurele geschiedenis up-to-date houden zonder WARP-refs of -objecten in de bronrepository op te slaan.

```bash
# Daemon expliciet starten
npx @flyingrobots/graft daemon

# Of laat de stdio-bridge de daemon automatisch starten of ermee verbinden
npx @flyingrobots/graft serve --runtime daemon
```

Daemon-sessies starten ongebonden. De kortste agentflow is:

1. Roep een gerouteerde repositorytool aan zoals `safe_read` met een expliciete `cwd`
   overal binnen de beoogde Git worktree.
2. Graft resolveert en opent de canonieke omvattende worktree met het standaard capaciteitsprofiel van de daemon en voert dan de aanroep uit zonder de actieve werkruimtebinding te wijzigen.
3. Roep optioneel `workspace_list_opened` aan om de geopende worktrees te inspecteren.

Wanneer meerdere agenten één daemon-backed MCP-sessie delen, kunnen repositorytools hun eigen expliciete route dragen: geef `cwd` aan `safe_read`, `file_outline`, `read_range`, `changed_since`, `graft_diff`, `graft_since`, `graft_map`, `code_show`, `code_find` of `code_refs` om die aanroep tegen de gevraagde worktree te openen en te resolveren zonder de actieve werkruimte te wijzigen. Een ontbrekende `cwd` gebruikt nog steeds de actieve binding, dus een ongebonden sessie heeft eerst een expliciete route of een expliciete open/bind nodig.

Gebruik `workspace_open` wanneer u een worktree wilt activeren of zijn capaciteiten wilt configureren. Voor controle op een lager niveau via het control plane gebruikt u `workspace_authorize` gevolgd door `workspace_bind`.

WARP-persistentie is privé sidecar-state, geen state van de bronrepository. Standaard maakt Graft kale repositories aan onder
`~/.graft/graphs/<project>/<worktree>/<actor>/warp.git`, of onder
`$GRAFT_ROOT_PATH/graphs` wanneer die variabele is ingesteld. De leesbare paden
dragen identiteitssuffixen, en aparte worktrees en MCP-sessies ontvangen
aparte graafopslagplaatsen. Geavanceerde `graphRoot`-overrides falen gesloten (fail closed) als ze leeg zijn,
via een symlink-alias verwijzen of overlappen met de bronworktree of gemeenschappelijke Git-directory.

Zie [docs/SETUP.md](./docs/SETUP.md) voor client-specifieke bootstrap en configuratie van het daemon-control plane.

### 3. API — In-Process Integratie
Integreer Graft direct wanneer u structurele leesacties of syntaxdata wilt zonder een subprocess te starten of via het MCP-transport te gaan.

**Beheerde repo-leesacties** (dezelfde beleidsafdwinging als MCP, geen ontvangstbewijzen):
```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**In-proces toolaanroepen met ontvangstbewijzen** (volledig MCP-gedrag, geen subprocess):
```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**Editor-native syntax highlighting** (Tree-Sitter WASM, geen I/O, viewportbewust):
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
// bundle.syntax.spans — highlightbereiken alleen voor het zichtbare viewport
```

`createProjectionBundle` beheert de levenscyclus van de WASM-buffer intern. Gebruik `createStructuredBuffer` direct als u een buffer over meerdere operaties wilt vasthouden en `dispose()` zelf wilt beheren.

**Edict projectiebrug** (niet-opgeslagen `.edict`-buffer naar syntax/Core/Target IR):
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
// edict?.core en edict?.targetIr bewaren de werkelijke status van beschikbare/geblokkeerde/mislukte slots.
```

Deze bridge roept de projectie-CLI van Edict aan via JSONL op stdin. Hij voert Echo niet uit, laat geen bundles toe en vereist niet dat de editorbuffer op schijf bestaat. Hosts kunnen `language: "edict"` samen met een registry doorgeven voor synthetische, niet-opgeslagen buffers, zoals naamloze editortabbladen. Directe `edictProjector`-injectie blijft ondersteund voor hosts met één taal.

---

## Snelle start
```bash
# 1. Bootstrap de repo: maak .graftignore aan, voeg agentinstructies toe
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Start de server (repo-local stdio MCP)
npx @flyingrobots/graft serve
```

## Bijdragen met publieke zichtbaarheid

Voor bugs, capaciteitsverzoeken en ideeën, begin bij
[GitHub Issues](https://github.com/flyingrobots/graft/issues).
Die wachtrij is het publieke gezicht voor prioriteiten en discussie. Interne uitvoering en ontwerpdiscipline blijven vastgelegd in
`docs/method/backlog/` en `docs/design/`, zodat details deterministisch blijven voor bijdragers.

---

## Documentatie

| Document | Wat het behandelt |
|----------|-----------------|
| [Technical Teardown](./docs/TECHNICAL_TEARDOWN.md) | Diepgaande zero-to-hero-uitleg: toegangspunten, golden paths, dataschema's, beleidsmachine, WARP, sessiebeheer, afwegingen |
| [Guide](./GUIDE.md) | Oriëntatie, de snelle weg en agent-bootstrapping |
| [Setup Guide](./docs/SETUP.md) | Client-specifieke MCP-setup, openen van de werkruimte bij de eerste aanroep en configuratie van het daemon-control plane |
| [Advanced Guide](./ADVANCED_GUIDE.md) | Pipeline internals, worldlines en daemon-mechanismen |
| [Architecture](./ARCHITECTURE.md) | Autoritatieve structurele referentie: Poorten, Adapters, WARP |
| [Public API Contract](./docs/public-api.md) | Semver-publiek root-importoppervlak en stabiliteitsbeleid |
| [Three-Surface Capability Matrix](./docs/three-surface-capability-matrix.md) | Functiebasislijn van API / CLI / MCP en gelijkwaardigheid van de oppervlakken |
| [Repo Topology](./docs/repo-topology.md) | Waar API, CLI, MCP en core zich bevinden in de bronboom |
| [Security Model](./docs/strategy/security-model.md) | Vertrouwensgrenzen van de same-user daemon, authz en observability |
| [Causal Provenance](./docs/strategy/causal-provenance.md) | Transportsessies, causale werkruimtes, strands en betrouwbare overdracht |
| [North Star](./NORTHSTAR.md) | Stackpositie op lange termijn en een op Continuum gerichte richting |
| [Vision](./docs/VISION.md) | Kernprincipes en de herkomstbewuste missie |
| [Method](./METHOD.md) | Werkdoctrine van de repo en de cycluslus |
| [Issue visibility and backlog mapping](./docs/github-issues-mirroring.md) | Publieke issue-triage plus synchronisatie met de interne backlog |

---

Gebouwd met precisie door [FLYING ROBOTS](https://github.com/flyingrobots)