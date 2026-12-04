# Graft (グラフト)

コーディングエージェント向けのコンテキストガバナーです。Graftは読み取りポリシーを強制し、エージェントが生のファイルをコンテキストウィンドウに丸ごと流し込むのではなく、コードベースの構造的に正しい最小限のビューだけを消費するようにします。

[![npm バージョン](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![Graft デモ](./docs/assets/graft.svg)

---

## TL;DR — 30秒で実行開始

**概要**: Graftは、AIコーディングエージェントとファイルシステムの間に入ります。ファイル全体をコンテキストウィンドウに流し込む代わりに、構造的に正しい最小限のビューを返します。小さなファイルなら全文、大きなファイルならASTから導出したアウトライン、シークレットやバイナリなら明確な拒否です。ツールのレスポンスにはレシートが付くため、エージェントは自分がどれだけコンテキストを消費したかを正確に把握できます。

**導入する理由**: 素朴にファイルを読むエージェントは、ロックファイルやminifyされた出力、10行しか必要ないのに2,000行あるモジュールでコンテキストウィンドウを埋めてしまいます。Graftはこれを自動的に解決します。

```bash
# インストールしてリポジトリをブートストラップ
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# サーバーを起動（stdio経由のMCP — エージェントの接続先はここ）
npx @flyingrobots/graft serve

# または、今すぐCLIからガバナンス付きの読み取りを試す
npx @flyingrobots/graft read safe src/app.ts
```

以上です。`init`は`.graftignore`の雛形を作成し、エージェント向けの読み取りガイダンスを追記し、渡したフラグに応じたクライアント設定を書き出します。`serve`はstdioで待ち受けを開始します。エージェントはファイルを直接読む代わりに`safe_read`を呼び出し、残りはGraftが処理します。

---

## 問題点

AIコーディングエージェントは、新人開発者と同じやり方でファイルを読みます。毎回、丸ごと取り込むのです。2,000行のモジュールがそのままコンテキストウィンドウに入ります。ロックファイルも、コンパイル済みの出力も、`.env`もです。

コンテキストウィンドウには限りがあります。いっぱいになると、エージェントは既に読んだ内容を忘れ始めます。性能は落ち、ハルシネーションは増え、ノイズにトークンを費やすことになります。

Graftはエージェントとファイルシステムの間に入り、シンプルなルールを強制します。それは「**構造的に正しい最小限のビューを返す**」ことです。

- 小さなファイル？ 全文を返します。
- 大きなファイル？ 構造的なアウトライン（関数名、シグネチャ、行範囲）を返します。特定の関数本体が必要なら、エージェントは範囲指定の読み取りで掘り下げられます。
- バイナリ、シークレット、ロックファイル？ 機械可読な理由コードと代替案を添えて、明確に拒否します。

ツールのレスポンスにはレシートが付きます。消費したバイト数、回避したバイト数、セッションの深さ、ポリシー判定です。エージェントは自己調整でき、オペレーターは監査できます。

---

## なぜGraftなのか？

- **パーサーに基づくアウトライン**: アウトラインはヒューリスティックな行スキャンではなく、Tree-SitterのASTから生成されます。関数シグネチャ、クラス階層、ジャンプテーブルは、JavaScript、TypeScript、Rust、Python、Go、GraphQL、JSON、TOML、YAML、Markdownなどにわたって構造的に正確です。

- **機械可読なコントラクト**: ツールのレスポンスには、バージョン付きの`_schema`メタデータと判定レシートが含まれます。エージェントは文章をスクレイピングすることなく結果を判断できます。レシートにはセッションの累積統計が蓄積されるため、エージェントは予算を使いすぎていることに気づけます。

- **Git履歴をまたぐ構造的メモリ**: WARP（Structural Worldline Memory）は、git-warpをバックエンドとする現行の構造履歴レイヤーです。ソースをエージェントのコンテキストに流し込むことなく、構造的に何が変わったか（どのシンボルが追加、削除、リネームされたか）を問い合わせられます。Graftは`StructuralReadingPort`という境界に収束しつつあり、同等性が実証された後はEchoが主要な因果履歴の基盤になれるようにしています。

- **セッションガバナンス**: `GovernorTracker`は、暴走するツールループ、セッション終盤の大きな読み取り、編集とbashの空回りといったアンチパターンを監視します。トリップワイヤーのシグナルはレシートに表示されるため、コンテキストが尽きる前にエージェントやオペレーターが対処できます。

- **産業グレードのデーモン**: 同一ユーザーのローカルランタイムが、マルチリポジトリの認可、永続モニター、共有ワーカープールを管理します。WARPコンテキストは、リポジトリ、ワークツリー、アクターが完全に一致するレーン内でウォームな状態に保たれます。また、ベアのサイドカーリポジトリにより、あるエージェントの作業グラフはソースリポジトリからも他のエージェントのレーンからも切り離されます。

---

## 3つの公式エントリーポイント

Graftは、CLI、MCP、APIという3つの公式な製品エントリーポイントを通じて機能を提供します。MCPには2つのランタイムがあります。単一のチェックアウト向けのリポジトリローカルstdioと、マルチリポジトリセッション向けのデーモンバックエンドstdioです。

### 1. CLI — オペレーターおよびデバッグワークフロー

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

CLIの各プロセスは出力して終了するため、スクリプトから扱う際の挙動が予測しやすくなります。WARPの構造履歴を使うコマンドは、安定したプライベートなCLIサイドカーにグラフを永続化するため、後続の呼び出しはソースリポジトリに書き込むことなくその履歴を再利用できます。この安定性は、ワークツリーごとに1つのオペレーターレーンという形をとります。同じワークツリーで実行される個別の単発CLIプロセスは、意図的にそれを共有します。分離された作業履歴が必要な並列エージェントは、別々のMCPセッションを使ってください。

### 2. MCP — エージェントセッション

#### リポジトリローカル Stdio

単一リポジトリでのエージェント作業に最もシンプルな方法です。現在のチェックアウトが権限の基準になります。ワークスペースのバインドは不要です。

```bash
npx @flyingrobots/graft serve
```

MCPクライアントをこのプロセスに接続してください。Graftはstdin/stdout上でJSON-RPCを話します。同じバイナリが非TTYのstdioを自動検出してserveモードに入るため、引数なしの`npx @flyingrobots/graft`もパイプ経由で起動されればMCPサーバーとして動作します。

#### デーモンバックエンド Stdio

長時間稼働する、またはマルチリポジトリのエージェント作業のための、同一ユーザーの永続ランタイムです。リポジトリ/ワークツリー/アクターが完全に一致するWARPコンテキストはデーモン内でウォームに保たれ、永続モニターはWARPのrefやオブジェクトをソースリポジトリに保存することなく、構造履歴を最新に保てます。

```bash
# デーモンを明示的に開始
npx @flyingrobots/graft daemon

# または、stdioブリッジにデーモンを自動起動/接続させる
npx @flyingrobots/graft serve --runtime daemon
```

デーモンセッションは未バインドの状態で開始します。最短のエージェントフローは次のとおりです。

1. `safe_read`などのルーティング対応リポジトリツールを、対象のGitワークツリー内の任意の場所を指す明示的な`cwd`付きで呼び出します。
2. Graftは、そのパスを含む正規のワークツリーを解決し、デフォルトのデーモン機能プロファイルで開いたうえで、アクティブなワークスペースのバインドを変更せずに呼び出しを実行します。
3. 必要に応じて`workspace_list_opened`を呼び出し、開かれたワークツリーを確認します。

複数のエージェントが1つのデーモンバックエンドMCPセッションを共有する場合、リポジトリツールはそれぞれ明示的なルートを指定できます。`safe_read`、`file_outline`、`read_range`、`changed_since`、`graft_diff`、`graft_since`、`graft_map`、`code_show`、`code_find`、`code_refs`に`cwd`を渡すと、アクティブなワークスペースを変更せずに、指定したワークツリーを開いてその呼び出しを解決します。`cwd`を省略した場合は引き続きアクティブなバインドが使われるため、未バインドのセッションでは、明示的なルートを指定するか、先に明示的にopen/bindする必要があります。

ワークツリーをアクティブにしたい場合や、その機能を設定したい場合は`workspace_open`を使います。より低レベルなコントロールプレーンの運用では、`workspace_authorize`に続けて`workspace_bind`を使います。

WARPの永続データは、ソースリポジトリの状態ではなく、プライベートなサイドカーの状態です。デフォルトでは、Graftは`~/.graft/graphs/<project>/<worktree>/<actor>/warp.git`に、または`$GRAFT_ROOT_PATH`が設定されている場合は`$GRAFT_ROOT_PATH/graphs`の下にベアリポジトリを作成します。人が読めるパス名には識別用のサフィックスが付き、ワークツリーやMCPセッションが異なれば別々のグラフストアが割り当てられます。高度な`graphRoot`の上書きは、空の場合、シンボリックリンクによるエイリアスの場合、ソースワークツリーや共通Gitディレクトリと重なる場合に、フェイルクローズします。

クライアント固有のブートストラップやデーモンコントロールプレーンの設定については、[docs/SETUP.md](./docs/SETUP.md) を参照してください。

### 3. API — インプロセス統合

サブプロセスを起動したりMCPトランスポートを経由したりせずに、構造的な読み取りや構文データを利用したい場合は、Graftを直接組み込みます。

**ガバナンス付きのリポジトリ読み取り**（MCPと同じポリシー適用、レシートなし）:

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**レシート付きのインプロセスツール呼び出し**（MCPと同等の完全な動作、サブプロセスなし）:

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**エディタネイティブなシンタックスハイライト**（Tree-Sitter WASM、I/Oなし、ビューポート対応）:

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
// bundle.syntax.spans — 表示中のビューポートに限ったハイライト範囲
```

`createProjectionBundle`はWASMバッファのライフサイクルを内部で管理します。複数の操作にわたってバッファを保持し、`dispose()`を自分で管理したい場合は、`createStructuredBuffer`を直接使ってください。

**Edictプロジェクションブリッジ**（未保存の`.edict`バッファから構文/Core/Target IRへ）:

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
// edict?.core と edict?.targetIr は、利用可能/ブロック/失敗というスロットの状態をそのまま保持します。
```

このブリッジは、stdin経由のJSONLでEdictのプロジェクションCLIを呼び出します。Echoを実行したり、バンドルを受け入れ（admit）たりはせず、エディタバッファがディスク上に存在する必要もありません。
ホストは`language: "edict"`とレジストリを渡すことで、無題のエディタタブのような合成された未保存バッファも扱えます。単一言語のホスト向けに、`edictProjector`を直接注入する方法も引き続きサポートされています。

---

## クイックスタート

```bash
# 1. リポジトリをブートストラップ: .graftignoreの雛形を作成し、エージェント向けの指示を追加
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. サーバーを起動（リポジトリローカルのstdio MCP）
npx @flyingrobots/graft serve
```

## 公開の場でのコントリビュート

バグ報告、機能リクエスト、アイデアは[GitHub Issues](https://github.com/flyingrobots/graft/issues)からお寄せください。優先度や議論はそこで公開されます。内部の実行計画と設計の厳密さは引き続き`docs/method/backlog/`と`docs/design/`で管理され、コントリビューターにとって詳細が明確に定まるようになっています。

---

## ドキュメント

| ドキュメント | 内容 |
|----------|---------------|
| [技術解説](./docs/TECHNICAL_TEARDOWN.md) | ゼロから深く理解するための詳細解説：エントリーポイント、ゴールデンパス、データスキーマ、ポリシーエンジン、WARP、セッションガバナンス、トレードオフ |
| [ガイド](./GUIDE.md) | 全体像、最短ルート、エージェントのブートストラップ |
| [セットアップガイド](./docs/SETUP.md) | クライアント別のMCP設定、最初の呼び出しでのワークスペースのオープン、デーモンのコントロールプレーン運用 |
| [上級ガイド](./ADVANCED_GUIDE.md) | パイプラインの内部構造、ワールドライン、デーモンの仕組み |
| [アーキテクチャ](./ARCHITECTURE.md) | 構造に関する正式なリファレンス：ポート、アダプター、WARP |
| [公開API契約](./docs/public-api.md) | Semverで公開されるルートインポートのAPI面と安定性ポリシー |
| [3サーフェス機能マトリクス](./docs/three-surface-capability-matrix.md) | API / CLI / MCPの機能ベースラインと対等性の方針 |
| [リポジトリ構成](./docs/repo-topology.md) | API、CLI、MCP、コアがソースツリーのどこにあるか |
| [セキュリティモデル](./docs/strategy/security-model.md) | 同一ユーザーデーモンの信頼境界、認可、可観測性 |
| [因果的来歴](./docs/strategy/causal-provenance.md) | トランスポートセッション、因果ワークスペース、ストランド、ハンドオフの真実 |
| [ノーススター](./NORTHSTAR.md) | スタック内での長期的な位置づけと、Continuumを見据えた方向性 |
| [ビジョン](./docs/VISION.md) | 中核となる原則と、来歴を重視するミッション |
| [メソッド](./METHOD.md) | リポジトリでの作業方針とサイクルループ |
| [Issueの公開とバックログの対応付け](./docs/github-issues-mirroring.md) | 公開Issueのトリアージと内部バックログの同期 |

---

[FLYING ROBOTS](https://github.com/flyingrobots)が精魂込めて構築しました。