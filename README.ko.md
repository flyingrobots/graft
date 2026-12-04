# Graft (그라프트)

코딩 에이전트를 위한 컨텍스트 거버너입니다. Graft는 읽기 정책을 강제하여, 에이전트가 원본 파일을 컨텍스트 윈도우에 통째로 쏟아붓는 대신 코드베이스에서 구조적으로 올바른 최소한의 뷰만 소비하도록 합니다.

[![npm 버전](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Graft 데모](./docs/assets/graft.svg)

---

## TL;DR — 30초 만에 실행 준비 완료

**무엇인가**: Graft는 AI 코딩 에이전트와 파일 시스템 사이에 위치합니다. 파일 전체를 컨텍스트 윈도우에 쏟아붓는 대신, 구조적으로 올바른 최소한의 뷰를 반환합니다. 작은 파일은 전체 내용, 큰 파일은 AST 기반 아웃라인, 시크릿과 바이너리는 단호한 거부입니다. 도구 응답에는 영수증이 포함되므로 에이전트는 자신이 컨텍스트를 얼마나 소비했는지 정확히 알 수 있습니다.

**왜 필요한가**: 파일을 단순하게 읽는 에이전트는 lockfile, 압축(minified)된 출력물, 그리고 10줄만 필요했던 2,000줄짜리 모듈로 컨텍스트 윈도우를 채워 버립니다. Graft는 이를 자동으로 해결합니다.

```bash
# 설치 및 저장소 부트스트랩
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 서버 시작 (stdio 기반 MCP — 에이전트가 여기에 연결하도록 설정)
npx @flyingrobots/graft serve

# 또는 지금 바로 CLI에서 거버넌스가 적용된 읽기를 시도
npx @flyingrobots/graft read safe src/app.ts
```

이것으로 끝입니다. `init`은 `.graftignore`를 생성하고, 에이전트 읽기 가이드를 추가하며, 전달한 플래그에 맞는 클라이언트 설정을 작성합니다. `serve`는 stdio에서 대기를 시작합니다. 에이전트는 파일을 직접 읽는 대신 `safe_read`를 호출하고, 나머지는 Graft가 처리합니다.

---

## 문제점

AI 코딩 에이전트는 신입 개발자와 똑같은 방식으로 파일을 읽습니다. 매번 통째로 가져옵니다. 2,000줄짜리 모듈이 그대로 컨텍스트 윈도우에 들어갑니다. lockfile도, 컴파일된 출력물도, `.env`도 마찬가지입니다.

컨텍스트 윈도우는 유한합니다. 가득 차면 에이전트는 이미 읽은 내용을 잊기 시작합니다. 성능이 떨어지고, 환각이 늘어나며, 노이즈에 토큰을 낭비하게 됩니다.

Graft는 에이전트와 파일 시스템 사이에서 단순한 규칙 하나를 강제합니다. 바로 "**구조적으로 올바른 최소한의 뷰를 반환한다**"는 것입니다.

- 작은 파일? 전체 내용을 반환합니다.
- 큰 파일? 구조적 아웃라인(함수 이름, 시그니처, 줄 범위)을 반환합니다. 특정 함수 본문이 필요하면 에이전트가 범위 읽기로 파고들 수 있습니다.
- 바이너리, 시크릿, lockfile? 기계가 읽을 수 있는 사유 코드와 대안 제안을 담아 단호하게 거부합니다.

도구 응답에는 영수증이 포함됩니다. 소비한 바이트, 절약한 바이트, 세션 깊이, 정책 결정입니다. 에이전트는 스스로 조절할 수 있고, 운영자는 감사할 수 있습니다.

---

## 왜 Graft인가?

- **파서 기반 아웃라인**. 아웃라인은 휴리스틱한 줄 스캔이 아니라 Tree-Sitter AST에서 생성됩니다. 함수 시그니처, 클래스 계층, 점프 테이블은 JavaScript, TypeScript, Rust, Python, Go, GraphQL, JSON, TOML, YAML, Markdown 등 전반에서 구조적으로 정확합니다.

- **기계가 읽을 수 있는 계약**. 도구 응답에는 버전이 지정된 `_schema` 메타데이터와 결정 영수증이 포함됩니다. 에이전트는 산문을 파싱하지 않고도 결과를 판단할 수 있습니다. 영수증에는 세션 누적 통계가 쌓이므로 에이전트는 예산을 과하게 쓰고 있을 때 이를 알 수 있습니다.

- **Git 히스토리 전반의 구조적 메모리**. WARP(Structural Worldline Memory)는 현재 git-warp 기반의 구조적 히스토리 계층입니다. 소스를 에이전트 컨텍스트에 쏟아붓지 않고도 구조적으로 무엇이 바뀌었는지(어떤 심볼이 추가, 제거, 이름 변경되었는지) 조회할 수 있습니다. Graft는 `StructuralReadingPort` 경계로 수렴하고 있으며, 동등성이 입증되면 Echo가 주요 인과 히스토리 기반이 될 수 있도록 합니다.

- **세션 거버넌스**. `GovernorTracker`는 폭주하는 도구 루프, 세션 후반의 대용량 읽기, 편집/bash 반복(thrash) 같은 안티패턴을 감시합니다. 트립와이어 신호가 영수증에 나타나므로, 컨텍스트가 소진되기 전에 에이전트와 운영자가 조치할 수 있습니다.

- **산업 등급 데몬**. 동일 사용자 로컬 런타임이 멀티 저장소 권한 부여, 영구 모니터, 공유 워커 풀을 관리합니다. WARP 컨텍스트는 저장소, 워크트리, 액터가 정확히 일치하는 레인 안에서 웜 상태로 유지되며, 베어 사이드카 저장소는 한 에이전트의 작업 그래프를 소스 저장소와 다른 모든 에이전트의 레인으로부터 분리합니다.

---

## 세 가지 공식 진입점

Graft는 CLI, MCP, API라는 세 가지 공식 제품 진입점을 통해 기능을 제공합니다. MCP에는 두 가지 런타임이 있습니다. 단일 체크아웃을 위한 저장소 로컬 stdio와 멀티 저장소 세션을 위한 데몬 기반 stdio입니다.

### 1. CLI — 운영자 및 디버깅 워크플로우

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

각 CLI 프로세스는 출력 후 종료되므로 스크립트에서의 동작을 예측하기 쉽습니다. WARP 구조적 히스토리를 사용하는 명령은 안정적인 비공개 CLI 사이드카에 그래프를 저장하므로, 이후 호출은 소스 저장소에 쓰지 않고도 그 히스토리를 재사용할 수 있습니다. 이 안정성은 워크트리당 하나의 운영자 레인이라는 형태입니다. 같은 워크트리에서 실행되는 별개의 일회성 CLI 프로세스들은 의도적으로 이를 공유합니다. 격리된 작업 히스토리가 필요한 병렬 에이전트는 별도의 MCP 세션을 사용해야 합니다.

### 2. MCP — 에이전트 세션

#### 저장소 로컬 Stdio

단일 저장소 에이전트 작업을 위한 가장 간단한 방법입니다. 현재 체크아웃이 권한의 기준이 됩니다. 워크스페이스 바인딩은 필요하지 않습니다.

```bash
npx @flyingrobots/graft serve
```

MCP 클라이언트가 이 프로세스에 연결하도록 설정하세요. Graft는 stdin/stdout으로 JSON-RPC 통신을 합니다. 같은 바이너리가 비TTY stdio를 자동으로 감지해 serve 모드로 진입하므로, 인수 없이 실행한 `npx @flyingrobots/graft`도 파이프로 연결되면 MCP 서버로 동작합니다.

#### 데몬 기반 Stdio

장시간 실행되거나 여러 저장소를 다루는 에이전트 작업을 위한, 동일 사용자 영구 런타임입니다. 저장소/워크트리/액터가 정확히 일치하는 WARP 컨텍스트는 데몬 안에서 웜 상태로 유지되며, 영구 모니터는 WARP ref나 객체를 소스 저장소에 저장하지 않고도 구조적 히스토리를 최신 상태로 유지할 수 있습니다.

```bash
# 데몬 명시적 시작
npx @flyingrobots/graft daemon

# 또는 stdio 브리지가 데몬을 자동 시작/연결하도록 함
npx @flyingrobots/graft serve --runtime daemon
```

데몬 세션은 바인딩되지 않은 상태로 시작합니다. 가장 짧은 에이전트 흐름은 다음과 같습니다.

1. `safe_read` 같은 라우팅 가능한 저장소 도구를, 대상 Git 워크트리 내부 어디든 가리키는 명시적 `cwd`와 함께 호출합니다.
2. Graft가 해당 경로를 포함하는 정규 워크트리를 찾아 기본 데몬 기능 프로필로 연 뒤, 활성 워크스페이스 바인딩을 바꾸지 않고 호출을 실행합니다.
3. 필요하면 `workspace_list_opened`를 호출해 열린 워크트리를 확인합니다.

여러 에이전트가 하나의 데몬 기반 MCP 세션을 공유할 때, 저장소 도구는 각자 명시적 경로를 지정할 수 있습니다. `safe_read`, `file_outline`, `read_range`, `changed_since`, `graft_diff`, `graft_since`, `graft_map`, `code_show`, `code_find`, `code_refs`에 `cwd`를 전달하면, 활성 워크스페이스를 바꾸지 않고 요청한 워크트리를 열어 해당 호출을 처리합니다. `cwd`가 없으면 여전히 활성 바인딩을 사용하므로, 바인딩되지 않은 세션에서는 명시적 경로를 지정하거나 먼저 명시적으로 open/bind해야 합니다.

워크트리를 활성화하거나 기능을 구성하려면 `workspace_open`을 사용하세요. 더 낮은 수준의 컨트롤 플레인 제어가 필요하면 `workspace_authorize` 다음에 `workspace_bind`를 사용하세요.

WARP 영속 데이터는 소스 저장소 상태가 아니라 비공개 사이드카 상태입니다. 기본적으로 Graft는 `~/.graft/graphs/<project>/<worktree>/<actor>/warp.git`에, 또는 `$GRAFT_ROOT_PATH`가 설정된 경우 `$GRAFT_ROOT_PATH/graphs` 아래에 베어 저장소를 생성합니다. 사람이 읽을 수 있는 경로 이름에는 식별용 접미사가 붙으며, 워크트리와 MCP 세션마다 별도의 그래프 저장소가 할당됩니다. 고급 `graphRoot` 재정의는 값이 비어 있거나, 심볼릭 링크로 별칭 처리되었거나, 소스 워크트리 또는 공통 Git 디렉터리와 겹치면 안전하게 실패(fail closed)합니다.

클라이언트별 부트스트랩 및 데몬 컨트롤 플레인 설정에 대해서는 [docs/SETUP.md](./docs/SETUP.md)를 참조하십시오.

### 3. API — 인프로세스 통합

서브프로세스를 띄우거나 MCP 전송 계층을 거치지 않고 구조적 읽기나 구문 데이터를 사용하려면 Graft를 직접 임베드하세요.

**거버넌스가 적용된 저장소 읽기**(MCP와 동일한 정책 적용, 영수증 없음):

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**영수증이 포함된 인프로세스 도구 호출**(완전한 MCP 동작, 서브프로세스 없음):

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**에디터 네이티브 구문 강조**(Tree-Sitter WASM, I/O 없음, 뷰포트 인식):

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
// bundle.syntax.spans — 보이는 뷰포트에 대해서만 계산된 하이라이트 범위
```

`createProjectionBundle`은 WASM 버퍼 수명 주기를 내부에서 관리합니다. 여러 작업에 걸쳐 버퍼를 유지하면서 `dispose()`를 직접 관리해야 한다면 `createStructuredBuffer`를 직접 사용하세요.

**Edict 프로젝션 브리지**(저장되지 않은 `.edict` 버퍼에서 구문/Core/Target IR로):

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
// edict?.core 와 edict?.targetIr 는 사용 가능/차단됨/실패 슬롯 상태를 그대로 보존합니다.
```

이 브리지는 stdin JSONL로 Edict의 프로젝션 CLI를 호출합니다. Echo를 실행하거나 번들을 승인(admit)하지 않으며, 에디터 버퍼가 디스크에 존재할 필요도 없습니다.
호스트는 `language: "edict"`와 레지스트리를 함께 전달해, 제목 없는 에디터 탭 같은 합성된 미저장 버퍼도 처리할 수 있습니다. 단일 언어 호스트를 위해 `edictProjector`를 직접 주입하는 방식도 계속 지원됩니다.

---

## 빠른 시작

```bash
# 1. 저장소 부트스트랩: .graftignore 생성, 에이전트 지침 추가
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. 서버 시작 (저장소 로컬 stdio MCP)
npx @flyingrobots/graft serve
```

## 공개적으로 기여하기

버그, 기능 요청, 아이디어는 [GitHub Issues](https://github.com/flyingrobots/graft/issues)에서 시작하세요. 우선순위와 논의는 그곳에서 공개적으로 진행됩니다. 내부 실행 계획과 설계의 엄밀함은 여전히 `docs/method/backlog/`와 `docs/design/`에서 관리되므로, 기여자에게 세부 사항이 명확하게 유지됩니다.

---

## 문서

| 문서 | 다루는 내용 |
|----------|---------------|
| [기술 해부](./docs/TECHNICAL_TEARDOWN.md) | 처음부터 깊이 있게 파고드는 심층 분석: 진입점, 골든 패스, 데이터 스키마, 정책 엔진, WARP, 세션 거버넌스, 트레이드오프 |
| [가이드](./GUIDE.md) | 전체 개요, 빠른 경로, 에이전트 부트스트랩 |
| [설정 가이드](./docs/SETUP.md) | 클라이언트별 MCP 설정, 첫 호출 시 워크스페이스 열기, 데몬 컨트롤 플레인 운영 방식 |
| [고급 가이드](./ADVANCED_GUIDE.md) | 파이프라인 내부 구조, 월드라인, 데몬 동작 방식 |
| [아키텍처](./ARCHITECTURE.md) | 공식 구조 레퍼런스: 포트, 어댑터, WARP |
| [공개 API 계약](./docs/public-api.md) | Semver로 공개되는 루트 import 표면과 안정성 정책 |
| [3가지 표면 기능 매트릭스](./docs/three-surface-capability-matrix.md) | API / CLI / MCP 기능 기준선과 동등성 방침 |
| [저장소 구조](./docs/repo-topology.md) | API, CLI, MCP, 코어가 소스 트리의 어디에 있는지 |
| [보안 모델](./docs/strategy/security-model.md) | 동일 사용자 데몬의 신뢰 경계, 인증/인가, 관측 가능성 |
| [인과적 출처](./docs/strategy/causal-provenance.md) | 전송 세션, 인과 워크스페이스, 스트랜드, 핸드오프의 진실 |
| [노스스타](./NORTHSTAR.md) | 스택 내 장기적 위치와 Continuum을 지향하는 방향 |
| [비전](./docs/VISION.md) | 핵심 원칙과 출처를 중시하는 미션 |
| [방법론](./METHOD.md) | 저장소 작업 원칙과 사이클 루프 |
| [이슈 가시성 및 백로그 매핑](./docs/github-issues-mirroring.md) | 공개 이슈 분류 및 내부 백로그 동기화 |

---

[FLYING ROBOTS](https://github.com/flyingrobots)가 정성껏 만들었습니다.