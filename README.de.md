# Graft

Ein Kontext-Governor für Coding Agents. Graft erzwingt eine Leseerichtlinie, sodass Agenten die kleinstmögliche strukturell korrekte Ansicht einer Codebasis verbrauchen und nicht ganze Rohdateien in ihr Kontextfenster kippen.

[![npm version](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Graft Demo](./docs/assets/graft.svg)

---

## TL;DR — Startklar in 30 Sekunden

**Was es ist**: Graft befindet sich zwischen Ihrem KI-Coding-Agenten und dem Dateisystem. Anstatt ganze Dateien ins Kontextfenster zu kippen, liefert es die minimale strukturell korrekte Ansicht – vollständige Inhalte für kleine Dateien, AST-abgeleitete Übersichten für große und harte Ablehnungen bei Secrets und Binärdateien. Die Tool-Antworten tragen Belege, sodass der Agent genau weiß, wie viel Kontext er verbraucht hat.

**Warum Sie es wollen**: Agenten, die Dateien naiv lesen, füllen ihr Kontextfenster mit Lockfiles, minifizierten Ausgaben und 2000-zeiligen Modulen, von denen sie nur 10 Zeilen benötigten. Graft behebt dies automatisch.

```bash
# Repository installieren und bootstrappen
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# Dienst starten (MCP über stdio – richten Sie Ihren Agenten darauf aus)
npx @flyingrobots/graft serve

# Oder versuchen Sie es jetzt mit einem gesteuerten Lesezugriff über die CLI
npx @flyingrobots/graft read safe src/app.ts
```

Das war's. `init` erstellt `.graftignore`, fügt die Leseanweisungen für Agenten hinzu und schreibt die Client-Konfiguration, die Sie über die übergebenen Flags anfordern. `serve` lauscht dann auf stdio. Ihr Agent ruft `safe_read` auf, statt Dateien direkt zu lesen, und Graft kümmert sich um den Rest.

---

## Das Problem

KI-Coding-Agenten lesen Dateien genauso wie ein Entwickler im ersten Jahr: Sie holen sich jedes Mal die ganze Datei. Ein 2000-zeiliges Modul kommt direkt ins Kontextfenster. Auch das Lockfile. Auch die kompilierte Ausgabe. Auch die `.env`.

Kontextfenster sind endlich. Sobald sie voll sind, beginnt der Agent zu vergessen, was er bereits gelesen hat. Die Leistung verschlechtert sich. Halluzinationen nehmen zu. Sie verbrauchen Tokens für Rauschen.

Graft sitzt zwischen dem Agenten und dem Dateisystem und setzt eine einfache Regel durch: **die minimale strukturell korrekte Ansicht liefern**.

- Kleine Datei? Vollständige Inhalte.
- Große Datei? Eine strukturelle Übersicht – Funktionsnamen, Signaturen, Zeilenbereiche. Der Agent kann mit einem Range-Read tiefer eintauchen, wenn er einen spezifischen Funktionskörper benötigt.
- Binärdatei, Secret oder Lockfile? Harte Ablehnung mit einem maschinenlesbaren Begründungscode und einer vorgeschlagenen Alternative.

Tool-Antworten tragen Belege: verbrauchte Bytes, vermiedene Bytes, Sitzungstiefe, Richtlinienentscheidung. Agenten können sich selbst regulieren. Betreiber können prüfen.

---

## Warum Graft?

- **Parser-gestützte Übersichten.** Übersichten basieren auf Tree-Sitter ASTs, nicht auf heuristischer Zeilensuche. Funktionssignaturen, Klassenhierarchien und Sprungtabellen sind strukturell exakt für JavaScript, TypeScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML, Markdown und mehr.

- **Maschinenlesbare Verträge.** Tool-Antworten enthalten versionierte `_schema`-Metadaten und Entscheidungsbelege. Agenten werten Ergebnisse aus, ohne Fließtext parsen zu müssen. Die Belege führen kumulative Sitzungsstatistiken, sodass Agenten wissen, wann sie ihr Budget verbrennen.

- **Strukturelles Gedächtnis über Git-Verlauf.** WARP (Structural Worldline Memory) ist die aktuelle git-warp-gestützte Schicht für die strukturelle Historie. Fragen Sie ab, was sich strukturell geändert hat – welche Symbole hinzugefügt, entfernt oder umbenannt wurden –, ohne Quellcode in den Agentenkontext zu kippen. Graft bewegt sich auf eine `StructuralReadingPort`-Grenze zu, sodass Echo zum primären Substrat für die kausale Historie werden kann, sobald Parität nachgewiesen ist.

- **Sitzungssteuerung.** Der `GovernorTracker` achtet auf Anti-Patterns: außer Kontrolle geratene Tool-Schleifen, große Lesezugriffe spät in der Sitzung, Edit/Bash-Thrashing. Tripwire-Signale erscheinen in den Belegen, sodass Agenten und Betreiber Maßnahmen ergreifen können, bevor der Kontext erschöpft ist.

- **Daemon in Industriequalität.** Eine lokale Laufzeitumgebung unter demselben Benutzer verwaltet die Multi-Repo-Autorisierung, persistente Monitore und gemeinsam genutzte Worker-Pools. WARP-Kontexte bleiben innerhalb ihrer exakten Repository-, Worktree- und Akteur-Lanes warm, während Bare-Sidecar-Repositories den Arbeitsgraphen eines Agenten sowohl aus dem Quellrepository als auch aus der Lane jedes anderen Agenten heraushalten.

---

## Drei offizielle Einstiegspunkte

Graft stellt seine Fähigkeiten durch drei offizielle Produktzugänge bereit: CLI, MCP und API. MCP verfügt über zwei Laufzeitumgebungen: repo-local stdio für einen einzelnen Checkout und daemon-backed stdio für Multi-Repo-Sitzungen.

### 1. CLI — Betreiber- und Debugging-Workflows

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

Jeder CLI-Prozess gibt seine Ausgabe aus und beendet sich, was Skripte vorhersagbar hält. Befehle, die die strukturelle WARP-Historie nutzen, persistieren ihren Graphen in einem stabilen, privaten CLI-Sidecar, sodass spätere Aufrufe diese Historie wiederverwenden können, ohne ins Quellrepository zu schreiben. Diese Stabilität bedeutet eine Betreiber-Lane pro Worktree: separate einmalige CLI-Prozesse im selben Worktree teilen sie absichtlich. Parallele Agenten, die isolierte Arbeitsgeschichten benötigen, sollten separate MCP-Sitzungen verwenden.

### 2. MCP — Agentensitzungen

#### Repo-Local Stdio

Der einfachste Weg für die Einzel-Repo-Agentenarbeit. Der aktuelle Checkout ist die Autorität. Keine Workspace-Bindung erforderlich.

```bash
npx @flyingrobots/graft serve
```

Richten Sie Ihren MCP-Client auf diesen Prozess aus. Graft spricht JSON-RPC über stdin/stdout. Das gleiche Binary erkennt automatisch non-TTY stdio und geht in den Serve-Modus über — daher funktioniert `npx @flyingrobots/graft` ohne Argumente als MCP-Server, wenn es über eine Pipe angebunden ist.

#### Daemon-Backed Stdio

Ein persistenter Same-User-Laufzeitdienst für langlaufende oder Multi-Repo-Agentenarbeit. Exakte Repository/Worktree/Akteur WARP-Kontexte bleiben im Daemon warm, und persistente Monitore können die strukturelle Historie aktuell halten, ohne WARP-Referenzen oder Objekte im Quellrepository zu speichern.

```bash
# Daemon explizit starten
npx @flyingrobots/graft daemon

# Oder lassen Sie die stdio-Bridge den Daemon automatisch starten bzw. sich mit ihm verbinden
npx @flyingrobots/graft serve --runtime daemon
```

Daemon-Sitzungen starten ohne Bindung. Der kürzeste Agentenfluss ist:

1. Rufen Sie ein geroutetes Repository-Tool wie `safe_read` mit einem expliziten `cwd` irgendwo innerhalb des Ziel-Git-Worktrees auf.
2. Graft löst den kanonischen umgebenden Worktree auf und öffnet ihn mit dem Standard-Fähigkeitsprofil des Daemons, dann führt es den Aufruf aus, ohne die aktive Workspace-Bindung zu ändern.
3. Optional rufen Sie `workspace_list_opened` auf, um die geöffneten Worktrees zu inspizieren.

Wenn mehrere Agenten eine daemon-backed MCP-Sitzung teilen, können Repo-Tools ihre eigene explizite Route führen: übergeben Sie `cwd` an `safe_read`, `file_outline`, `read_range`, `changed_since`, `graft_diff`, `graft_since`, `graft_map`, `code_show`, `code_find` oder `code_refs`, um diesen Aufruf gegen den angeforderten Worktree zu öffnen und aufzulösen, ohne den aktiven Workspace zu ändern. Ein fehlender `cwd` verwendet immer noch die aktive Bindung, daher benötigt eine ungebundene Sitzung entweder eine explizite Route oder zuerst ein explizites Öffnen/Binden.

Verwenden Sie `workspace_open`, wenn Sie einen Worktree aktivieren oder seine Fähigkeiten konfigurieren möchten. Für eine Low-Level-Steuerung über die Control Plane verwenden Sie `workspace_authorize` gefolgt von `workspace_bind`.

WARP-Persistenz ist privater Sidecar-Zustand, kein Zustand des Quellrepositorys. Standardmäßig erstellt Graft Bare Repositories unter `~/.graft/graphs/<project>/<worktree>/<actor>/warp.git` oder unter `$GRAFT_ROOT_PATH/graphs`, wenn diese Variable gesetzt ist. Die lesbaren Pfadnamen tragen Identitätssuffixe, und separate Worktrees sowie MCP-Sitzungen erhalten separate Graph Stores. Erweiterte `graphRoot`-Überschreibungen schlagen sicher fehl (fail closed), wenn sie leer sind, über einen Symlink auf einen anderen Pfad zeigen oder sich mit dem Quell-Worktree oder dem gemeinsamen Git-Verzeichnis überschneiden.

Siehe [docs/SETUP.md](./docs/SETUP.md) für das client-spezifische Bootstrapping und die Konfiguration der Daemon-Control-Plane.

### 3. API — In-Prozess-Integration

Betten Sie Graft direkt ein, wenn Sie strukturelle Lesezugriffe oder Syntaxdaten benötigen, ohne einen Subprozess zu starten oder den MCP-Transport zu durchlaufen.

**Gesteuerte Repo-Lesezugriffe** (gleiche Richtliniendurchsetzung wie MCP, ohne Belege):

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**In-Prozess-Tool-Aufrufe mit Belegen** (volles MCP-Verhalten, ohne Subprozess):

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**Editor-native Syntaxhervorhebung** (Tree-Sitter WASM, kein I/O, Viewport-bewusst):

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
// bundle.syntax.spans — Hervorhebungsbereiche nur für den sichtbaren Viewport
```

`createProjectionBundle` verwaltet den Lebenszyklus des WASM-Puffers intern. Verwenden Sie `createStructuredBuffer` direkt, wenn Sie einen Puffer über mehrere Operationen halten und `dispose()` selbst verwalten müssen.

**Edict Projection Bridge** (ungespeicherter `.edict`-Puffer zu Syntax/Core-/Target-IR):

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
// edict?.core und edict?.targetIr bewahren den tatsächlichen Slot-Status (available/blocked/failed).
```

Diese Bridge ruft Edicts Projection-CLI über stdin-JSONL auf. Sie führt Echo nicht aus, lässt keine Bundles zu und setzt nicht voraus, dass der Editor-Puffer auf der Festplatte existiert. Hosts können `language: "edict"` zusammen mit einer Registry für synthetische ungespeicherte Puffer übergeben, etwa unbenannte Editor-Tabs. Die direkte `edictProjector`-Injektion wird für Single-Language-Hosts weiterhin unterstützt.

---

## Kurzanleitung

```bash
# 1. Repository bootstrappen: .graftignore erstellen, Agentenanweisungen anlegen
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Dienst starten (repo-local stdio MCP)
npx @flyingrobots/graft serve
```

## Mit öffentlicher Sichtbarkeit beitragen

Für Fehler, Funktionsanfragen und Ideen beginnen Sie bei
[GitHub Issues](https://github.com/flyingrobots/graft/issues).
Diese Warteschlange ist die öffentliche Ansicht für Prioritäten und Diskussionen. Die interne Umsetzung und die Design-Sorgfalt liegen weiterhin in
`docs/method/backlog/` und `docs/design/`, sodass die Details für Mitwirkende deterministisch bleiben.

---

## Dokumentation

| Dokument | Inhalt |
|----------|---------------|
| [Technical Teardown](./docs/TECHNICAL_TEARDOWN.md) | Umfassender Deep Dive von null bis Experte: Einstiegspunkte, Golden Paths, Daten-Schemas, Richtlinien-Engine, WARP, Sitzungssteuerung, Kompromisse |
| [Guide](./GUIDE.md) | Orientierung, der schnelle Pfad und Agenten-Bootstrapping |
| [Setup Guide](./docs/SETUP.md) | Client-spezifische MCP-Einrichtung, Workspace-Öffnung beim ersten Aufruf und Daemon-Control-Plane-Konfiguration |
| [Advanced Guide](./ADVANCED_GUIDE.md) | Pipeline-Interna, Worldlines und Daemon-Mechanik |
| [Architecture](./ARCHITECTURE.md) | Autoritative strukturelle Referenz: Ports, Adapters, WARP |
| [Public API Contract](./docs/public-api.md) | Semver-öffentliche Root-Importoberfläche und Stabilitätsrichtlinie |
| [Three-Surface Capability Matrix](./docs/three-surface-capability-matrix.md) | Funktionsbasis von API / CLI / MCP und Gleichrangigkeit der Oberflächen |
| [Repo Topology](./docs/repo-topology.md) | Wo API, CLI, MCP und Kern im Quellbaum leben |
| [Security Model](./docs/strategy/security-model.md) | Same-User-Daemon-Vertrauensgrenzen, Authz und Beobachtbarkeit |
| [Causal Provenance](./docs/strategy/causal-provenance.md) | Transport-Sitzungen, kausale Workspaces, Stränge und Übergabe-Wahrheit |
| [North Star](./NORTHSTAR.md) | Langfristige Stack-Position und an Continuum ausgerichtete Richtung |
| [Vision](./docs/VISION.md) | Kernprinzipien und die herkunftsbewusste Mission |
| [Method](./METHOD.md) | Repo-Arbeitsdoktrin und der Zyklus |
| [Issue visibility and backlog mapping](./docs/github-issues-mirroring.md) | Öffentliche Issue-Triage plus interne Backlog-Synchronisation |

---

Entwickelt mit Präzision von [FLYING ROBOTS](https://github.com/flyingrobots)
