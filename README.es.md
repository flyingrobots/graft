# Graft

Un gobernador de contexto para agentes de codificación. Graft aplica una política de lectura para que los agentes consuman la vista estructuralmente correcta más pequeña de una base de código, en lugar de volcar archivos brutos en su ventana de contexto.

[![npm version](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Demo de Graft](./docs/assets/graft.svg)

---

## TL;DR — Listo en 30 Segundos

**Qué es**: Graft se sitúa entre tu agente de codificación IA y el sistema de archivos. En lugar de volcar archivos enteros en la ventana de contexto, devuelve la vista mínima estructuralmente correcta: contenido completo para archivos pequeños, esquemas derivados de AST para los grandes y rechazos firmes para secretos y binarios. Las respuestas de las herramientas llevan recibos para que los agentes sepan exactamente cuánto contexto han consumido.

**Por qué lo quieres**: Los agentes que leen archivos de forma ingenua llenan su ventana de contexto con lockfiles, salida minificada y módulos de 2000 líneas de los que solo necesitaban 10. Graft soluciona esto automáticamente.

```bash
# Instalar e inicializar tu repositorio
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# Empezar a servir (MCP sobre stdio — apunta tu agente aquí)
npx @flyingrobots/graft serve

# O prueba una lectura gobernada desde la CLI ahora mismo
npx @flyingrobots/graft read safe src/app.ts
```

Eso es todo. `init` genera el `.graftignore`, añade las pautas de lectura para agentes y escribe la configuración del cliente solicitada por los flags que pasas. `serve` empieza a escuchar en stdio. Tu agente llama a `safe_read` en lugar de leer archivos directamente, y Graft se encarga del resto.

---

## El Problema

Los agentes de codificación IA leen los archivos como lo haría un desarrollador de primer año: agarran el archivo completo, cada vez. Un módulo de 2000 líneas va directo a la ventana de contexto. También el lockfile. También la salida compilada. También el `.env`.

Las ventanas de contexto son finitas. Una vez que se llenan, el agente empieza a olvidar lo que ya leyó. El rendimiento se degrada. Aumentan las alucinaciones. Gastas tokens en ruido.

Graft se sitúa entre el agente y el sistema de archivos y aplica una regla simple: **devolver la vista mínima estructuralmente correcta**.

- ¿Archivo pequeño? Contenido completo.
- ¿Archivo grande? Un esquema estructural: nombres de funciones, firmas, rangos de línea. El agente puede profundizar con una lectura por rango si necesita el cuerpo de una función específica.
- ¿Binario, secreto o lockfile? Rechazo firme con un código de razón legible por máquina y una alternativa sugerida.

Las respuestas de las herramientas llevan recibos: bytes consumidos, bytes evitados, profundidad de sesión, decisión de política. Los agentes pueden autorregularse. Los operadores pueden auditar.

---

## ¿Por qué Graft?

- **Esquemas basados en parser.** Los esquemas provienen de los AST de Tree-Sitter, no del escaneo heurístico de líneas. Las firmas de función, las jerarquías de clase y las tablas de salto son estructuralmente precisas en JavaScript, TypeScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML, Markdown y más.

- **Contratos legibles por máquina.** Las respuestas de las herramientas contienen metadatos `_schema` versionados y recibos de decisión. Los agentes razonan sobre los resultados sin tener que extraerlos de texto en prosa. Los recibos acumulan estadísticas de sesión acumuladas para que los agentes sepan cuándo están agotando el presupuesto.

- **Memoria estructural a través del historial de Git.** WARP (Structural Worldline Memory) es la capa actual de historial estructural basada en git-warp. Consulta qué cambió estructuralmente —qué símbolos se agregaron, eliminaron o renombraron— sin volcar código fuente en el contexto del agente. Graft está convergiendo hacia un límite de `StructuralReadingPort` para que Echo pueda convertirse en el sustrato principal de historial causal una vez demostrada la paridad.

- **Gobernanza de sesión.** El `GovernorTracker` vigila los antipatrones: bucles de herramientas descontrolados, lecturas grandes tardías en la sesión, vaivén de edición/bash (thrashing). Las señales de alerta aparecen en los recibos para que agentes y operadores actúen antes de que se agote el contexto.

- **Daemon de grado industrial.** Un entorno de ejecución local bajo el mismo usuario gestiona la autorización multi-repo, los monitores persistentes y los pools de workers compartidos. Los contextos WARP se mantienen calientes dentro de sus carriles exactos de repositorio, árbol de trabajo y actor, mientras que los repositorios sidecar bare mantienen el grafo de trabajo de un agente fuera del repositorio fuente y del carril de cualquier otro agente.

---

## Tres Puntos de Entrada Oficiales

Graft expone capacidades a través de tres puntos de entrada oficiales del producto: CLI, MCP y API. MCP tiene dos entornos de ejecución: stdio local del repositorio para un único checkout y stdio respaldado por daemon para sesiones multi-repo.

### 1. CLI — Flujos de Trabajo del Operador y Depuración

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

Cada proceso CLI imprime su salida y termina, lo que hace predecible el scripting. Los comandos que utilizan el historial estructural WARP persisten su grafo en un sidecar CLI privado estable, por lo que las invocaciones posteriores pueden reutilizar ese historial sin escribir en el repositorio fuente. Esa estabilidad implica un carril de operador por árbol de trabajo: procesos CLI puntuales separados en el mismo árbol de trabajo lo comparten intencionadamente. Los agentes paralelos que necesitan historiales de trabajo aislados deben usar sesiones MCP separadas.

### 2. MCP — Sesiones del Agente

#### Stdio Local del Repositorio

El camino más sencillo para el trabajo de agentes de repositorio único. El checkout actual es la autoridad. No se requiere enlace de espacio de trabajo.

```bash
npx @flyingrobots/graft serve
```

Dirige tu cliente MCP a este proceso. Graft habla JSON-RPC sobre stdin/stdout. El mismo binario detecta automáticamente el stdio no TTY y entra automáticamente en modo serve, así que `npx @flyingrobots/graft` sin argumentos funciona como servidor MCP cuando se usa a través de una tubería.

#### Stdio Respaldado por Daemon

Un entorno de ejecución persistente del mismo usuario para trabajo de agentes de larga duración o multi-repo. Los contextos WARP exactos de repositorio/árbol de trabajo/actor se mantienen calientes dentro del daemon, y los monitores persistentes pueden mantener actualizado el historial estructural sin almacenar referencias o ​​objetos WARP en el repositorio fuente.

```bash
# Iniciar el daemon explícitamente
npx @flyingrobots/graft daemon

# O deja que el puente stdio inicie el daemon o se conecte a él automáticamente
npx @flyingrobots/graft serve --runtime daemon
```

Las sesiones del daemon comienzan sin vincular. El flujo de agente más corto es:

1. Llamar a una herramienta de repositorio enrutada como `safe_read` con un `cwd` explícito en cualquier parte dentro del árbol de trabajo Git objetivo.
2. Graft resuelve y abre el árbol de trabajo canónico que lo contiene con el perfil de capacidades predeterminado del daemon, luego ejecuta la llamada sin cambiar el enlace de espacio de trabajo activo.
3. Opcionalmente llamar a `workspace_list_opened` para inspeccionar los árboles de trabajo abiertos.

Cuando varios agentes comparten una sesión MCP respaldada por daemon, las herramientas del repositorio pueden llevar su propia ruta explícita: pasa `cwd` a `safe_read`, `file_outline`, `read_range`, `changed_since`, `graft_diff`, `graft_since`, `graft_map`, `code_show`, `code_find` o `code_refs` para abrir y resolver esa llamada contra el árbol de trabajo solicitado sin cambiar el espacio de trabajo activo. Si falta `cwd`, se sigue usando la vinculación activa, por lo que una sesión sin vincular necesita una ruta explícita o abrir/vincular explícitamente primero.

Usa `workspace_open` cuando quieras activar un árbol de trabajo o configurar sus capacidades. Para un control de más bajo nivel del plano de control, usa `workspace_authorize` seguido de `workspace_bind`.

La persistencia WARP es estado sidecar privado, no estado del repositorio fuente. Por defecto, Graft crea repositorios bare en `~/.graft/graphs/<project>/<worktree>/<actor>/warp.git`, o en `$GRAFT_ROOT_PATH/graphs` cuando se establece esa variable. Los nombres de ruta legibles llevan sufijos de identidad, y los árboles de trabajo y las sesiones MCP separadas reciben almacenes de grafos separados. Las anulaciones avanzadas de `graphRoot` fallan de forma cerrada (fail closed) cuando están vacías, son alias mediante enlaces simbólicos o se superponen con el árbol de trabajo fuente o el directorio común de Git.

Consulta [docs/SETUP.md](./docs/SETUP.md) para el bootstrap específico de cada cliente y la configuración del plano de control del daemon.

### 3. API — Integración en Proceso

Integra Graft directamente cuando quieras lecturas estructurales o datos de sintaxis sin iniciar un subproceso ni pasar por el transporte MCP.

**Lecturas de repositorio gobernadas** (mismo cumplimiento de política que MCP, sin recibos):

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**Llamadas a herramientas en proceso con recibos** (comportamiento completo de MCP, sin subproceso):

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**Resaltado de sintaxis nativo del editor** (Tree-Sitter WASM, sin E/S, consciente del viewport):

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
// bundle.syntax.spans — rangos de resaltado para el viewport visible solamente
```

`createProjectionBundle` posee el ciclo de vida del búfer WASM internamente. Usa `createStructuredBuffer` directamente si necesitas mantener un búfer a través de múltiples operaciones y gestionar `dispose()` tú mismo.

**Puente de proyección Edict** (búfer `.edict` con cambios sin guardar a sintaxis/Core/IR de destino):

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
// edict?.core y edict?.targetIr preservan el estado real de cada slot: disponible/bloqueado/fallido.
```

Este puente invoca la CLI de proyección de Edict mediante JSONL por stdin. No ejecuta Echo, no admite bundles ni requiere que el búfer del editor exista en disco. Los anfitriones pueden pasar `language: "edict"` con un registro para búferes sintéticos sin guardar, como las pestañas de editor sin título. La inyección directa de `edictProjector` sigue siendo compatible para anfitriones de un solo lenguaje.

---

## Inicio Rápido

```bash
# 1. Inicializar el repositorio: generar .graftignore, añadir instrucciones para agentes
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Empezar a servir (MCP stdio local del repositorio)
npx @flyingrobots/graft serve
```

## Contribuyendo con visibilidad pública

Para errores, solicitudes de capacidad e ideas, empieza en
[GitHub Issues](https://github.com/flyingrobots/graft/issues).
Esa cola es la vista pública para prioridades y discusión. La ejecución interna y el rigor del diseño aún residen en
`docs/method/backlog/` y `docs/design/`, para que los detalles sigan siendo determinísticos para los colaboradores.

---

## Documentación

| Documento | Qué cubre |
|----------|---------------|
| [Desglose Técnico](./docs/TECHNICAL_TEARDOWN.md) | Análisis a fondo de cero a experto: puntos de entrada, rutas principales (golden paths), esquemas de datos, motor de políticas, WARP, gobernanza de sesión, compensaciones |
| [Guía](./GUIDE.md) | Orientación, el camino rápido y la inicialización del agente |
| [Guía de configuración](./docs/SETUP.md) | Configuración MCP específica del cliente, apertura del espacio de trabajo en la primera llamada y configuración del plano de control del daemon |
| [Guía avanzada](./ADVANCED_GUIDE.md) | Funcionamiento interno del pipeline, worldlines y mecánica del daemon |
| [Arquitectura](./ARCHITECTURE.md) | Referencia estructural autorizada: Puertos, Adaptadores, WARP |
| [Contrato de API pública](./docs/public-api.md) | Superficie de importación raíz pública según Semver y política de estabilidad |
| [Matriz de capacidad de tres superficies](./docs/three-surface-capability-matrix.md) | Línea base de funcionalidades de API / CLI / MCP y paridad entre superficies |
| [Topología del repositorio](./docs/repo-topology.md) | Dónde viven la API, CLI, MCP y el núcleo en el árbol de origen |
| [Modelo de seguridad](./docs/strategy/security-model.md) | Límites de confianza del daemon del mismo usuario, autorización y observabilidad |
| [Procedencia causal](./docs/strategy/causal-provenance.md) | Sesiones de transporte, espacios de trabajo causales, strands y fidelidad de los traspasos |
| [Estrella Polar](./NORTHSTAR.md) | Posición de la pila a largo plazo y dirección orientada a Continuum |
| [Visión](./docs/VISION.md) | Principios fundamentales y misión consciente de la procedencia |
| [Método](./METHOD.md) | Doctrina de trabajo del repositorio y el bucle de ciclos |
| [Visibilidad de issues y mapeo del backlog](./docs/github-issues-mirroring.md) | Triaje público de issues más sincronización con el backlog interno |

---

Construido con precisión por [FLYING ROBOTS](https://github.com/flyingrobots)
