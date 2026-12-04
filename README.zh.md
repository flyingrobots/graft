# Graft

面向编码智能体的上下文治理器。Graft 强制执行读取策略，让智能体只消耗代码库中结构正确的最小视图，而不是把原始文件整个塞进上下文窗口。

[![npm 版本](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Graft 演示](./docs/assets/graft.svg)

---

## TL;DR — 30 秒即可上手

**这是什么**：Graft 位于 AI 编码智能体与文件系统之间。它不会把整个文件塞进上下文窗口，而是返回结构正确的最小视图——小文件返回完整内容，大文件返回基于 AST 的大纲，密钥和二进制文件则直接拒绝。工具响应附带回执，让智能体准确知道自己已消耗了多少上下文。

**为什么需要它**：简单粗暴读取文件的智能体，会用 lockfile、压缩后的输出，以及只需要其中 10 行的 2000 行模块填满上下文窗口。Graft 会自动解决这个问题。

```bash
# 安装并引导你的仓库
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 开始提供服务（通过 stdio 的 MCP — 将你的智能体指向这里）
npx @flyingrobots/graft serve

# 或者现在就尝试从 CLI 进行受控读取
npx @flyingrobots/graft read safe src/app.ts
```

就这么简单。`init` 会生成 `.graftignore` 脚手架，追加智能体读取指引，并根据你传入的参数写入对应的客户端配置。`serve` 开始在 stdio 上监听。智能体调用 `safe_read` 而不是直接读取文件，其余的交给 Graft 处理。

---

## 问题所在

AI 编码智能体读取文件的方式就像刚入行的开发者：每次都整个抓取。一个 2000 行的模块直接进入上下文窗口，lockfile 也是，编译产物也是，`.env` 也是。

上下文窗口是有限的。一旦填满，智能体就会开始遗忘已经读过的内容。性能下降，幻觉增多，token 都浪费在了噪音上。

Graft 位于智能体和文件系统之间，并执行一个简单的规则：**返回最小的结构正确视图**。

- 小文件？完整内容。
- 大文件？返回结构大纲——函数名、签名、行范围。如果需要某个具体的函数体，智能体可以通过范围读取深入查看。
- 二进制文件、密钥或 lockfile？直接拒绝，并附带机器可读的原因代码和替代建议。

工具响应附带回执：已消耗字节数、已节省字节数、会话深度、策略决定。智能体可以自我调节，运维人员可以审计。

---

## 为什么选择 Graft？

- **基于解析器的大纲。** 大纲来自 Tree-Sitter AST，而非启发式的逐行扫描。函数签名、类层次结构和跳转表在 JavaScript、TypeScript、Rust、Python、Go、GraphQL、JSON、TOML、YAML、Markdown 等语言中都在结构上准确。

- **机器可读的契约。** 工具响应携带带版本的 `_schema` 元数据和决策回执。智能体无需解析自然语言文本即可推断结果。回执会累积会话统计数据，让智能体知道自己何时在过度消耗预算。

- **跨 Git 历史的结构化记忆。** WARP（Structural Worldline Memory）是当前基于 git-warp 的结构化历史层。无需把源码塞进智能体上下文，即可查询结构上发生了哪些变化——哪些符号被添加、删除或重命名。Graft 正在向 `StructuralReadingPort` 边界收敛，以便在验证功能对等后，让 Echo 成为主要的因果历史底层。

- **会话治理。** `GovernorTracker` 会监视各种反模式：失控的工具循环、会话后期的大文件读取、编辑/bash 反复折腾。预警信号会出现在回执中，让智能体和运维人员在上下文耗尽之前采取行动。

- **工业级守护进程。** 同一用户的本地运行时负责管理多仓库授权、持久监视器和共享工作进程池。WARP 上下文在与仓库、工作树和 actor 精确对应的通道内保持预热，而裸 sidecar 仓库则让每个智能体的工作图既不进入源码仓库，也不进入其他任何智能体的通道。

---

## 三个官方入口点

Graft 通过三个官方产品入口提供能力：CLI、MCP 和 API。MCP 有两种运行时：面向单个检出目录的仓库本地 stdio，以及面向多仓库会话的守护进程 stdio。

### 1. CLI — 操作员和调试工作流程

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

每个 CLI 进程输出结果后即退出，因此脚本行为可预测。使用 WARP 结构化历史的命令会把图持久化到一个稳定的私有 CLI sidecar 中，后续调用无需写入源码仓库即可复用该历史。这种稳定性意味着每个工作树对应一个操作员通道：同一工作树中独立的一次性 CLI 进程会有意共享它。需要隔离工作历史的并行智能体应使用各自独立的 MCP 会话。

### 2. MCP — 智能体会话

#### 本地仓库 stdio

这是单仓库智能体工作最简单的方式。当前检出目录即为权威来源，无需绑定工作区。

```bash
npx @flyingrobots/graft serve
```

将你的 MCP 客户端指向此进程。Graft 通过 stdin/stdout 使用 JSON-RPC 通信。同一个二进制文件会自动检测非 TTY 的 stdio 并进入 serve 模式——因此不带参数的 `npx @flyingrobots/graft` 在通过管道调用时也能作为 MCP 服务器工作。

#### 守护进程支持的 Stdio

这是一个面向长时间运行或多仓库智能体工作的同用户持久运行时。与仓库/工作树/actor 精确对应的 WARP 上下文在守护进程内保持预热，持久监视器可以保持结构化历史的实时更新，而无需在源码仓库中存储 WARP 的 ref 或对象。

```bash
# 显式启动守护进程
npx @flyingrobots/graft daemon

# 或者让 stdio 桥接自动启动/连接到守护进程
npx @flyingrobots/graft serve --runtime daemon
```

守护进程会话启动时处于未绑定状态。最简短的智能体流程如下：

1. 调用支持路由的仓库工具（例如 `safe_read`），并传入指向目标 Git 工作树内任意位置的显式 `cwd`。
2. Graft 解析出包含该路径的规范工作树，以默认的守护进程能力配置打开它，然后执行调用，而不改变当前活动的工作区绑定。
3. 可选地调用 `workspace_list_opened` 来检查已打开的工作树。

当多个智能体共享一个守护进程 MCP 会话时，仓库工具可以各自携带显式路由：向 `safe_read`、`file_outline`、`read_range`、`changed_since`、`graft_diff`、`graft_since`、`graft_map`、`code_show`、`code_find` 或 `code_refs` 传入 `cwd`，即可针对指定的工作树打开并解析该次调用，而不改变当前活动的工作区。未提供 `cwd` 时仍使用活动绑定，因此未绑定的会话需要先提供显式路由，或先显式执行 open/bind。

如果要激活某个工作树或配置其能力，请使用 `workspace_open`。如需更底层的控制平面操作，请先调用 `workspace_authorize`，再调用 `workspace_bind`。

WARP 持久化数据属于私有 sidecar 状态，而不是源码仓库状态。默认情况下，Graft 会在
`~/.graft/graphs/<project>/<worktree>/<actor>/warp.git` 下创建裸仓库；若设置了 `$GRAFT_ROOT_PATH`，则改为在 `$GRAFT_ROOT_PATH/graphs` 下创建。可读的路径名带有身份后缀，不同的工作树和 MCP 会话会获得各自独立的图存储。高级的 `graphRoot` 覆盖在为空、经由符号链接别名，或与源码工作树或公共 Git 目录重叠时，会以失败关闭（fail closed）的方式拒绝。

有关客户端特定的引导和守护进程控制平面配置，请参阅 [docs/SETUP.md](./docs/SETUP.md)。

### 3. API — 进程内集成

如果你希望在不启动子进程、也不经过 MCP 传输层的情况下获取结构化读取或语法数据，可以直接嵌入 Graft。

**受治理的仓库读取**（与 MCP 相同的策略执行，不含回执）：

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**带回执的进程内工具调用**（完整的 MCP 行为，无需子进程）：

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**编辑器原生语法高亮**（Tree-Sitter WASM，无 I/O，感知视口）：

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
// bundle.syntax.spans — 仅限可见视口的高亮范围
```

`createProjectionBundle` 在内部管理 WASM 缓冲区生命周期。如果你需要在多次操作中持有缓冲区并自行管理 `dispose()`，请直接使用 `createStructuredBuffer`。

**Edict 投影桥接**（未保存的 `.edict` 缓冲区到语法/Core/Target IR）：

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
// edict?.core 和 edict?.targetIr 会如实保留可用/阻塞/失败的槽位状态。
```

此桥接通过 stdin JSONL 调用 Edict 的投影 CLI。它不会执行 Echo，不会准入（admit）bundle，也不要求编辑器缓冲区存在于磁盘上。
宿主可以传入 `language: "edict"` 和注册表，以处理合成的未保存缓冲区，例如无标题的编辑器标签页。对于单语言宿主，仍支持直接注入 `edictProjector`。

---

## 快速入门

```bash
# 1. 引导仓库：生成 .graftignore 脚手架，写入智能体指令
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. 开始提供服务（仓库本地 stdio MCP）
npx @flyingrobots/graft serve
```

## 公开参与贡献

如需报告 bug、提出功能请求或分享想法，请从
[GitHub Issues](https://github.com/flyingrobots/graft/issues) 开始。
那里是公开查看优先级和参与讨论的地方。内部的执行与设计严谨性仍保留在
`docs/method/backlog/` 和 `docs/design/` 中，以确保贡献者获得确定的细节。

---

## 文档

| 文档 | 涵盖内容 |
|----------|---------------|
| [技术拆解](./docs/TECHNICAL_TEARDOWN.md) | 从零到精通的深入解析：入口点、黄金路径、数据模式、策略引擎、WARP、会话治理、权衡取舍 |
| [指南](./GUIDE.md) | 入门导览、快速路径和智能体引导 |
| [设置指南](./docs/SETUP.md) | 各客户端的 MCP 配置、首次调用时打开工作区，以及守护进程控制平面配置 |
| [高级指南](./ADVANCED_GUIDE.md) | 管道内部机制、世界线和守护进程机制 |
| [架构](./ARCHITECTURE.md) | 权威结构参考：端口、适配器、WARP |
| [公共 API 契约](./docs/public-api.md) | 遵循语义化版本的根导入接口与稳定性策略 |
| [三接口能力矩阵](./docs/three-surface-capability-matrix.md) | API / CLI / MCP 功能基线与对等原则 |
| [仓库拓扑](./docs/repo-topology.md) | API、CLI、MCP 和核心在源码树中的位置 |
| [安全模型](./docs/strategy/security-model.md) | 同用户守护进程的信任边界、授权和可观测性 |
| [因果溯源](./docs/strategy/causal-provenance.md) | 传输会话、因果工作区、strand 以及交接真相 |
| [北极星](./NORTHSTAR.md) | 长期技术栈定位与面向 Continuum 的方向 |
| [愿景](./docs/VISION.md) | 核心原则和溯源感知使命 |
| [方法](./METHOD.md) | 仓库工作准则和周期循环 |
| [Issue 可见性与待办映射](./docs/github-issues-mirroring.md) | 公共 issue 分类以及内部待办同步 |

---

由 [FLYING ROBOTS](https://github.com/flyingrobots) 精心打造
