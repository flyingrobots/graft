# Graft

Um governante de contexto para agentes de codificação. O Graft aplica uma política de leitura, fazendo com que os agentes consumam a menor visão estruturalmente correta da base de código, em vez de despejar arquivos brutos na sua janela de contexto.

[![npm versão](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Demo do Graft](./docs/assets/graft.svg)

---

## TL;DR — Operacional em 30 Segundos

**O que é**: O Graft fica entre seu agente de codificação de IA e o sistema de arquivos. Em vez de despejar arquivos inteiros na janela de contexto, ele retorna a visão estruturalmente correta mínima — conteúdo completo para arquivos pequenos, outlines derivados do AST para os grandes e recusas categóricas para segredos e binários. As respostas das ferramentas carregam recibos, então os agentes sabem exatamente quanto contexto consumiram.

**Por que você quer isso**: Agentes que leem arquivos de forma ingênua preenchem sua janela de contexto com lockfiles, saída minificada e módulos de 2.000 linhas dos quais eles só precisavam de 10. O Graft conserta isso automaticamente.

```bash
# Instalar e fazer o bootstrap do seu repositório
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# Iniciar o servidor (MCP sobre stdio — aponte seu agente para cá)
npx @flyingrobots/graft serve

# Ou tente uma leitura governada a partir do CLI agora
npx @flyingrobots/graft read safe src/app.ts
```

É isso. `init` cria `.graftignore`, acrescenta diretrizes de leitura para agentes e escreve a configuração do cliente solicitada pelas flags que você passa. `serve` passa a escutar no stdio. Seu agente chama `safe_read` em vez de ler arquivos diretamente, e o Graft cuida do resto.

---

## O Problema

Agentes de codificação de IA leem arquivos da mesma forma que um desenvolvedor do primeiro ano: pegam tudo, toda vez. Um módulo de 2.000 linhas vai direto para a janela de contexto. O lockfile também. A saída compilada também. O `.env` também.

Janelas de contexto são finitas. Assim que se enchem, o agente começa a esquecer o que já leu. O desempenho se degrada. As alucinações aumentam. Você gasta tokens em ruído.

O Graft fica entre o agente e o sistema de arquivos e impõe uma regra simples: **retornar a visão estruturalmente correta mínima**.

- Arquivo pequeno? Conteúdo completo.
- Arquivo grande? Um outline estrutural — nomes de funções, assinaturas, intervalos de linha. O agente pode aprofundar com uma leitura por intervalo se precisar do corpo de uma função específica.
- Binário, segredo ou lockfile? Recusa categórica com um código de motivo legível por máquina e uma alternativa sugerida.

As respostas das ferramentas carregam recibos: bytes consumidos, bytes evitados, profundidade da sessão, decisão de política. Os agentes podem se autorregular. Operadores podem auditar.

---

## Por que Graft?

- **Outlines baseados em parser**. Os outlines vêm de ASTs do Tree-Sitter, não de varreduras heurísticas de linhas. Assinaturas de função, hierarquias de classe e tabelas de salto são estruturalmente precisas em JavaScript, TypeScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML, Markdown e mais.

- **Contratos legíveis por máquina**. As respostas das ferramentas carregam metadados `_schema` versionados e recibos de decisão. Os agentes raciocinam sobre os resultados sem precisar extrair informações de prosa. Os recibos acumulam estatísticas cumulativas da sessão para que os agentes saibam quando estão esgotando o orçamento.

- **Memória estrutural através do histórico Git**. WARP (Structural Worldline Memory) é a camada atual de histórico estrutural baseado em git-warp. Consulte o que mudou estruturalmente — quais símbolos foram adicionados, removidos ou renomeados — sem despejar código-fonte no contexto do agente. O Graft está convergindo para um limite `StructuralReadingPort`, para que o Echo possa se tornar o substrato primário de histórico causal depois que a paridade for comprovada.

- **Governança da Sessão**. O `GovernorTracker` monitora anti-padrões: loops de ferramenta descontrolados, leituras grandes no final da sessão, alternância frenética entre edição e bash (thrashing). Sinais de tripwire aparecem nos recibos para que os agentes e operadores possam agir antes que o contexto se esgote.

- **Daemon de grau industrial**. Um runtime local do mesmo usuário gerencia autorização multi-repo, monitores persistentes e pools de workers compartilhados. Os contextos WARP permanecem aquecidos dentro de suas pistas exatas de repositório, worktree e ator, enquanto os repositórios sidecar bare mantêm o grafo de trabalho de um agente fora do repositório de origem e da pista de qualquer outro agente.

---

## Três Pontos de Entrada Oficiais

O Graft expõe recursos por três pontos de entrada oficiais do produto: CLI, MCP e API. O MCP tem dois tempos de execução: stdio local do repositório para um checkout único e stdio baseado em daemon para sessões multi-repositório.

### 1. CLI — Fluxos de Trabalho do Operador e Depuração

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

Cada processo CLI imprime e sai, o que torna a criação de scripts previsível. Comandos que usam o histórico estrutural WARP persistem seu grafo em um sidecar CLI privado estável, para que invocações posteriores possam reutilizar esse histórico sem escrever no repositório de origem. Essa estabilidade significa uma pista de operador por worktree: processos CLI pontuais e separados no mesmo worktree a compartilham intencionalmente. Agentes paralelos que precisam de históricos de trabalho isolados devem usar sessões MCP separadas.

### 2. MCP — Sessões do Agente

#### Stdio Local do Repositório

O caminho mais simples para o trabalho de agente de repositório único. O checkout atual é a autoridade. Nenhum vínculo de workspace é necessário.

```bash
npx @flyingrobots/graft serve
```

Aponte seu cliente MCP para este processo. O Graft fala JSON-RPC sobre stdin/stdout. O mesmo binário detecta automaticamente stdio não TTY e entra no modo `serve` — então `npx @flyingrobots/graft` sem argumentos funciona como servidor MCP quando canalizado.

#### Stdio Baseado em Daemon

Um runtime persistente do mesmo usuário para trabalho de agente de longa duração ou multi-repositório. Os contextos WARP exatos de repositório/worktree/ator permanecem aquecidos no daemon, e monitores persistentes podem manter o histórico estrutural atualizado sem armazenar refs ou objetos WARP no repositório de origem.

```bash
# Iniciar o daemon explicitamente
npx @flyingrobots/graft daemon

# Ou deixe a ponte stdio iniciar o daemon ou se conectar a ele automaticamente
npx @flyingrobots/graft serve --runtime daemon
```

As sessões do daemon começam não vinculadas. O fluxo de agente mais curto é:

1. Chamar uma ferramenta de repositório roteada como `safe_read` com um `cwd` explícito em algum lugar dentro do worktree Git de destino.
2. O Graft resolve e abre o worktree canônico que o contém com o perfil de capacidades padrão do daemon e, em seguida, executa a chamada sem alterar o vínculo ativo do workspace.
3. Opcionalmente, chamar `workspace_list_opened` para inspecionar os worktrees abertos.

Quando vários agentes compartilham uma sessão MCP baseada em daemon, as ferramentas do repositório podem levar sua própria rota explícita: passar `cwd` para `safe_read`, `file_outline`, `read_range`, `changed_since`, `graft_diff`, `graft_since`, `graft_map`, `code_show`, `code_find` ou `code_refs` para abrir e resolver essa chamada no worktree solicitado sem alterar o workspace ativo. Sem `cwd`, o vínculo ativo continua sendo usado, então uma sessão não vinculada precisa de uma rota explícita ou de um open/bind explícito antes.

Use `workspace_open` quando quiser ativar um worktree ou configurar suas capacidades. Para um controle de mais baixo nível do plano de controle, use `workspace_authorize` seguido por `workspace_bind`.

A persistência WARP é estado privado do sidecar, não estado do repositório de origem. Por padrão, o Graft cria repositórios bare em `~/.graft/graphs/<project>/<worktree>/<actor>/warp.git` ou `$GRAFT_ROOT_PATH/graphs` quando essa variável é definida. Os nomes de caminho legíveis carregam sufixos de identidade, e worktrees e sessões MCP separados recebem armazenamentos de grafos separados. Substituições avançadas de `graphRoot` falham de forma fechada (fail closed) quando estão em branco, são aliases via link simbólico ou se sobrepõem ao worktree de origem ou ao diretório Git comum.

Consulte [docs/SETUP.md](./docs/SETUP.md) para bootstrapping específico do cliente e configuração de plano de controle do daemon.

### 3. API — Integração In-Process

Incorpore o Graft diretamente quando quiser leituras estruturais ou dados de sintaxe sem iniciar um subprocesso ou passar pelo transporte MCP.

**Leituras do repositório governadas** (mesma aplicação de política que MCP, sem recibos):

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**Chamadas de ferramenta in-process com recibos** (comportamento completo do MCP, sem subprocesso):

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**Realce de sintaxe nativo do editor**: (Tree-Sitter WASM, sem E/S, consciente da viewport)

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
// bundle.syntax.spans — intervalos de realce apenas para a viewport visível
```

`createProjectionBundle` gerencia o ciclo de vida do buffer WASM internamente. Use `createStructuredBuffer` diretamente se precisar manter um buffer por múltiplas operações e gerenciar `dispose()` você mesmo.

**Ponte de projeção Edict**: (buffer `.edict` não salvo para sintaxe/Core/IR de destino)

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
// edict?.core e edict?.targetIr preservam o estado real de cada slot: disponível/bloqueado/com falha.
```

Esta ponte invoca a CLI de projeção do Edict via JSONL no stdin. Não executa o Echo, não admite bundles e não requer que o buffer do editor exista no disco.
Os hosts podem passar `language: "edict"` com um registro para buffers sintéticos não salvos, como abas de editor sem título. A injeção direta de `edictProjector` ainda é suportada para hosts de linguagem única.

---

## Início Rápido

```bash
# 1. Fazer o bootstrap do repositório: gerar .graftignore, adicionar instruções para agentes
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Iniciar o servidor (MCP stdio local do repositório)
npx @flyingrobots/graft serve
```

## Contribuindo com visibilidade pública

Para bugs, solicitações de funcionalidade e ideias, comece em [GitHub Issues](https://github.com/flyingrobots/graft/issues). Essa fila é a visão pública para prioridades e discussão. A execução interna e o rigor do design ainda residem em `docs/method/backlog/` e `docs/design/`, para que os detalhes continuem determinísticos para os contribuidores.

---

## Documentação

| Documento | O que cobre |
|----------|---------------|
| [Detalhe Técnico](./docs/TECHNICAL_TEARDOWN.md) | Mergulho completo, do zero ao avançado: pontos de entrada, golden paths, esquemas de dados, motor de política, WARP, governança da sessão, trade-offs |
| [Guia](./GUIDE.md) | Orientação, caminho rápido e inicialização do agente |
| [Guia de Configuração](./docs/SETUP.md) | Configuração MCP específica do cliente, abertura do workspace na primeira chamada e configuração do plano de controle do daemon |
| [Guia Avançado](./ADVANCED_GUIDE.md) | Funcionamento interno do pipeline, worldlines e mecânica do daemon |
| [Arquitetura](./ARCHITECTURE.md) | Referência estrutural autoritativa: Portas, Adaptadores, WARP |
| [Contrato da API Pública](./docs/public-api.md) | Superfície de importação raiz pública segundo o Semver e política de estabilidade |
| [Matriz de Capacidade das Três Superfícies](./docs/three-surface-capability-matrix.md) | Linha de base de funcionalidades de API / CLI / MCP e paridade entre superfícies |
| [Topologia do Repositório](./docs/repo-topology.md) | Onde API, CLI, MCP e núcleo vivem na árvore de origem |
| [Modelo de Segurança](./docs/strategy/security-model.md) | Limites de confiança do daemon do mesmo usuário, autorização e observabilidade |
| [Proveniência Causal](./docs/strategy/causal-provenance.md) | Sessões de transporte, workspaces causais, strands e fidelidade do handover |
| [Estrela do Norte](./NORTHSTAR.md) | Posição da pilha de longo prazo e direção orientada ao Continuum |
| [Visão](./docs/VISION.md) | Princípios centrais e missão consciente da proveniência |
| [Método](./METHOD.md) | Doutrina de trabalho do repositório e o loop de ciclos |
| [Visibilidade de Issues e Mapeamento do Backlog](./docs/github-issues-mirroring.md) | Triagem pública de issues e sincronização interna do backlog |

---

Construído com precisão por [FLYING ROBOTS](https://github.com/flyingrobots)