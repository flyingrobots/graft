# Graft

Un gouverneur de contexte pour agents de codage. Graft applique une politique de lecture pour que les agents consomment la vue minimale structurellement correcte d'une base de code, au lieu de déverser des fichiers bruts dans leur fenêtre de contexte.

[![npm version](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Démo de Graft](./docs/assets/graft.svg)

---

## TL;DR — Prêt en 30 Secondes

**Qu'est-ce que c'est ?** Graft se situe entre votre agent de codage IA et le système de fichiers. Au lieu de déverser des fichiers entiers dans la fenêtre de contexte, il renvoie la vue minimale structurellement correcte : contenu complet pour les petits fichiers, plans dérivés de l'AST pour les grands et refus catégoriques pour les secrets et binaires. Les réponses des outils contiennent des reçus pour que les agents sachent exactement combien de contexte ils ont consommé.

**Pourquoi en avez-vous besoin ?** Les agents qui lisent les fichiers de manière naïve remplissent leur fenêtre de contexte avec des lockfiles, une sortie minifiée et des modules de 2000 lignes dont ils n'avaient besoin que de 10. Graft corrige cela automatiquement.

```bash
# Installer et initialiser votre dépôt
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# Commencer à servir (MCP sur stdio — pointez votre agent dessus)
npx @flyingrobots/graft serve

# Ou essayez dès maintenant une lecture gouvernée depuis la CLI
npx @flyingrobots/graft read safe src/app.ts
```

C'est tout. `init` génère le `.graftignore`, ajoute des consignes de lecture pour les agents et écrit la configuration client demandée par les flags que vous passez. `serve` commence à écouter sur stdio. Votre agent appelle `safe_read` au lieu de lire les fichiers directement, et Graft s'occupe du reste.

---

## Le Problème

Les agents de codage IA lisent les fichiers comme un développeur débutant : ils prennent tout, à chaque fois. Un module de 2000 lignes va droit dans la fenêtre de contexte. Le lockfile aussi. La sortie compilée aussi. Le `.env` aussi.

Les fenêtres de contexte sont finies. Une fois remplies, l'agent commence à oublier ce qu'il a déjà lu. La performance se dégrade. Les hallucinations augmentent. Vous brûlez des tokens pour du bruit.

Graft se situe entre l'agent et le système de fichiers et applique une règle simple : **renvoyer la vue minimale structurellement correcte**.

- Petit fichier ? Contenu complet.
- Grand fichier ? Un plan structurel : noms de fonctions, signatures, plages de lignes. L'agent peut approfondir avec une lecture par plage s'il a besoin du corps d'une fonction spécifique.
- Binaire, secret ou lockfile ? Refus catégorique avec un code de raison lisible par machine et une alternative suggérée.

Les réponses des outils contiennent des reçus : octets consommés, octets évités, profondeur de session, décision de politique. Les agents peuvent s'autoréguler. Les opérateurs peuvent auditer.

---

## Pourquoi Graft ?

- **Plans issus d'un parseur.** Les plans proviennent des AST Tree-Sitter, pas d'un balayage heuristique des lignes. Les signatures de fonctions, les hiérarchies de classe et les tables de saut sont structurellement précises en JavaScript, TypeScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML, Markdown et plus encore.

- **Contrats lisibles par machine.** Les réponses des outils contiennent les métadonnées `_schema` versionnées et les reçus de décision. Les agents raisonnent sur les résultats sans avoir à analyser de la prose. Les reçus cumulent des statistiques de session pour que les agents sachent quand ils épuisent le budget.

- **Mémoire structurelle à travers l'historique Git.** WARP (Structural Worldline Memory) est la couche actuelle d'historique structurel, adossée à git-warp. Interrogez ce qui a changé structurellement — quels symboles ont été ajoutés, supprimés ou renommés — sans déverser le code source dans le contexte de l'agent. Graft converge vers une frontière `StructuralReadingPort` pour qu'Echo puisse devenir le substrat principal de l'historique causal une fois la parité prouvée.

- **Gouvernance de session.** Le `GovernorTracker` surveille les anti-motifs : boucles d'outils incontrôlées, lectures volumineuses en fin de session, va-et-vient édition/bash (thrashing). Les signaux d'alarme apparaissent dans les reçus afin que les agents et les opérateurs agissent avant que le contexte ne soit épuisé.

- **Daemon de qualité industrielle.** Un environnement d'exécution local, propre à l'utilisateur, gère l'autorisation multi-repo, les moniteurs persistants et les pools de workers partagés. Les contextes WARP restent chauds dans leurs couloirs exacts de dépôt, d'arbre de travail et d'acteur, tandis que les dépôts sidecar bare maintiennent le graphe de travail d'un agent hors du dépôt source et du couloir de tout autre agent.

---

## Trois Points d'Entrée Officiels

Graft expose les capacités par trois points d'entrée officiels du produit : CLI, MCP et API. MCP dispose de deux environnements d'exécution : stdio local du dépôt pour un unique checkout et stdio adossé au daemon pour les sessions multi-repo.

### 1. CLI — Flux de travail de l'opérateur et débogage

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

Chaque processus CLI affiche son résultat puis se termine, ce qui rend le scripting prévisible. Les commandes utilisant l'historique structurel WARP persistent leur graphe dans un sidecar CLI privé stable, les invocations ultérieures pouvant réutiliser cet historique sans écrire dans le dépôt source. Cette stabilité implique un couloir d'opérateur par arbre de travail : des processus CLI ponctuels distincts dans le même arbre de travail le partagent intentionnellement. Les agents parallèles ayant besoin d'historiques de travail isolés doivent utiliser des sessions MCP séparées.

### 2. MCP — Sessions d'Agent

#### Stdio Local du Dépôt

Le chemin le plus simple pour le travail de l'agent sur dépôt unique. Le checkout actuel est l'autorité. Aucune liaison d'espace de travail requise.

```bash
npx @flyingrobots/graft serve
```

Dirigez votre client MCP vers ce processus. Graft parle JSON-RPC via stdin/stdout. Le même binaire détecte automatiquement le stdio non TTY et entre automatiquement en mode serve ; ainsi `npx @flyingrobots/graft` sans argument fonctionne comme serveur MCP lorsqu'il est utilisé via un pipe.

#### Stdio Adossé au Daemon

Un environnement d'exécution persistant utilisateur pour le travail de l'agent à longue durée ou multi-repo. Les contextes WARP exacts dépôt/arbre de travail/acteur restent chauds dans le daemon, et les moniteurs persistants peuvent maintenir à jour l'historique structurel sans stocker de références ou d'objets WARP dans le dépôt source.

```bash
# Démarrer le daemon explicitement
npx @flyingrobots/graft daemon

# Ou laissez le pont stdio démarrer le daemon ou s'y connecter automatiquement
npx @flyingrobots/graft serve --runtime daemon
```

Les sessions du daemon démarrent sans liaison. Le flux d'agent le plus court est :

1. Appeler un outil de dépôt routé tel que `safe_read` avec un `cwd` explicite n'importe où dans l'arbre de travail Git cible.
2. Graft résout et ouvre l'arbre de travail canonique qui le contient avec le profil de capacités par défaut du daemon, puis exécute l'appel sans changer la liaison d'espace de travail active.
3. Appeler optionnellement `workspace_list_opened` pour inspecter les arbres de travail ouverts.

Lorsque plusieurs agents partagent une session MCP adossée au daemon, les outils du dépôt peuvent porter leur propre route explicite : passez `cwd` à `safe_read`, `file_outline`, `read_range`, `changed_since`, `graft_diff`, `graft_since`, `graft_map`, `code_show`, `code_find` ou `code_refs` pour ouvrir et résoudre cet appel contre l'arbre de travail demandé sans changer l'espace de travail actif. Sans `cwd`, la liaison active est toujours utilisée : une session non liée a donc besoin soit d'une route explicite, soit d'une ouverture/liaison explicite au préalable.

Utilisez `workspace_open` lorsque vous voulez activer un arbre de travail ou configurer ses capacités. Pour un contrôle plus bas niveau du plan de contrôle, utilisez `workspace_authorize` suivi de `workspace_bind`.

La persistance WARP est un état sidecar privé, pas l'état du dépôt source. Par défaut, Graft crée des dépôts bare dans `~/.graft/graphs/<project>/<worktree>/<actor>/warp.git`, ou dans `$GRAFT_ROOT_PATH/graphs` lorsque cette variable est définie. Les noms de chemin lisibles portent des suffixes d'identité, et les arbres de travail et les sessions MCP séparés reçoivent des stockages de graphes distincts. Les surcharges avancées de `graphRoot` échouent de manière fermée (fail closed) lorsqu'elles sont vides, aliasées par lien symbolique ou qu'elles chevauchent l'arbre de travail source ou le répertoire Git commun.

Voir [docs/SETUP.md](./docs/SETUP.md) pour le bootstrap spécifique à chaque client et la configuration du plan de contrôle du daemon.

### 3. API — Intégration en Processus

Intégrez Graft directement lorsque vous voulez des lectures structurelles ou des données de syntaxe sans démarrer un sous-processus ni passer par le transport MCP.

**Lectures de dépôt gouvernées** (même application de politique que MCP, sans reçus) :

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**Appels d'outils en processus avec reçus** (comportement MCP complet, sans sous-processus) :

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**Coloration syntaxique native de l'éditeur** (Tree-Sitter WASM, sans E/S, conscient du viewport) :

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
// bundle.syntax.spans — plages de surbrillance pour le viewport visible uniquement
```

`createProjectionBundle` gère le cycle de vie du tampon WASM en interne. Utilisez `createStructuredBuffer` directement si vous avez besoin de maintenir un tampon à travers plusieurs opérations et de gérer `dispose()` vous-même.

**Pont de projection Edict** (tampon `.edict` non enregistré vers syntaxe/Core/IR cible) :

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
// edict?.core et edict?.targetIr préservent l'état réel de chaque slot : disponible/bloqué/en échec.
```

Ce pont invoque la CLI de projection d'Edict via du JSONL sur stdin. Il n'exécute pas Echo, n'admet pas de bundles et ne nécessite pas que le tampon de l'éditeur existe sur disque. Les hôtes peuvent passer `language: "edict"` avec un registre pour des tampons synthétiques non enregistrés, comme les onglets d'éditeur sans titre. L'injection directe de `edictProjector` reste prise en charge pour les hôtes mono-langage.

---

## Démarrage Rapide

```bash
# 1. Initialiser le dépôt : générer .graftignore, ajouter les instructions pour les agents
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Commencer à servir (MCP stdio local du dépôt)
npx @flyingrobots/graft serve
```

## Contribuer avec visibilité publique

Pour les bugs, les demandes de capacité et les idées, commencez par
[GitHub Issues](https://github.com/flyingrobots/graft/issues).
Cette file d'attente est la vue publique pour les priorités et les discussions. L'exécution interne et la rigueur de conception résident toujours dans
`docs/method/backlog/` et `docs/design/`, afin que les détails restent déterministes pour les contributeurs.

---

## Documentation

| Document | Ce qu'il couvre |
|----------|---------------|
| [Démantèlement technique](./docs/TECHNICAL_TEARDOWN.md) | Plongée en profondeur, de zéro à expert : points d'entrée, chemins privilégiés (golden paths), schémas de données, moteur de politique, WARP, gouvernance de session, compromis |
| [Guide](./GUIDE.md) | Orientation, le chemin rapide et l'initialisation de l'agent |
| [Guide de configuration](./docs/SETUP.md) | Configuration MCP spécifique au client, ouverture de l'espace de travail au premier appel et configuration du plan de contrôle du daemon |
| [Guide avancé](./ADVANCED_GUIDE.md) | Fonctionnement interne du pipeline, worldlines et mécanique du daemon |
| [Architecture](./ARCHITECTURE.md) | Référence structurelle faisant autorité : Ports, Adaptateurs, WARP |
| [Contrat API public](./docs/public-api.md) | Surface d'importation racine publique au sens de Semver et politique de stabilité |
| [Matrice de capacité des trois surfaces](./docs/three-surface-capability-matrix.md) | Ligne de base des fonctionnalités API / CLI / MCP et parité entre surfaces |
| [Topologie du dépôt](./docs/repo-topology.md) | Où vivent l'API, CLI, MCP et le noyau dans l'arbre source |
| [Modèle de sécurité](./docs/strategy/security-model.md) | Frontières de confiance du daemon propre à l'utilisateur, autorisation et observabilité |
| [Provenance causale](./docs/strategy/causal-provenance.md) | Sessions de transport, espaces de travail causaux, strands et fidélité des passations |
| [Étoile Polaire](./NORTHSTAR.md) | Position de pile à long terme et direction orientée vers Continuum |
| [Vision](./docs/VISION.md) | Principes fondamentaux et mission consciente de la provenance |
| [Méthode](./METHOD.md) | Doctrine de travail du dépôt et boucle de cycles |
| [Visibilité des issues et correspondance avec le backlog](./docs/github-issues-mirroring.md) | Tri public des issues et synchronisation avec le backlog interne |

---

Construit avec précision par [FLYING ROBOTS](https://github.com/flyingrobots)
