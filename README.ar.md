# Graft

Graft هو متحكم في السياق للوكلاء البرمجيين. يفرض سياسة القراءة بحيث يستهلك الوكلاء أصغر عرض صحيح هيكليًا لقاعدة الكود بدلاً من إلقاء الملفات الخام في نافذة السياق الخاصة بهم.

[![npm version](https://img.shields.io/npm/v/@flyingrobots/graft)](https://www.npmjs.com/package/@flyingrobots/graft)

![عرض Graft](./docs/assets/graft.svg)

---

## باختصار — جاهز للتشغيل في 30 ثانية

**ما هو**: يقع Graft بين وكيل الكود الخاص بك ونظام الملفات. بدلاً من إلقاء الملفات كاملة في نافذة السياق، يعيد الحد الأدنى من العرض الصحيح هيكليًا — المحتوى الكامل للملفات الصغيرة، ومخططات مشتقة من AST للملفات الكبيرة، ورفضًا قاطعًا للأسرار والملفات الثنائية. تحمل استجابات الأدوات إيصالات ليعرف الوكلاء بالضبط مقدار السياق الذي استهلكوه.

**لماذا تريده**: الوكلاء الذين يقرؤون الملفات بسذاجة يملؤون نافذة السياق بملفات القفل، والمخرجات المصغّرة، ووحدات من 2000 سطر لم يحتاجوا منها إلا إلى 10 أسطر. يصلح Graft ذلك تلقائيًا.

```bash
# Install and bootstrap your repo
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# Start serving (MCP over stdio — point your agent at this)
npx @flyingrobots/graft serve

# Or try a governed read from the CLI right now
npx @flyingrobots/graft read safe src/app.ts
```

هذا كل شيء. ينشئ `init` الملف `.graftignore`، ويضيف إرشادات القراءة للوكيل، ويكتب إعدادات العميل التي تطلبها الأعلام الممرَّرة. يبدأ `serve` الاستماع عبر stdio. يستدعي وكيلك `safe_read` بدلاً من قراءة الملفات مباشرة، ويتولى Graft الباقي.

---

## المشكلة

يقرأ وكلاء البرمجة بالذكاء الاصطناعي الملفات بالطريقة نفسها التي يقرأ بها مطور في سنته الأولى: يأخذون الملف كله، في كل مرة. تدخل وحدة من 2000 سطر مباشرة إلى نافذة السياق. وكذلك ملف القفل. وكذلك المخرجات المترجمة. وكذلك ملف `.env`.

نوافذ السياق محدودة. بمجرد امتلائها، يبدأ الوكيل في نسيان ما قرأه بالفعل. يتدهور الأداء. تزداد الهلوسات. وتحرق الرموز (tokens) على الضوضاء.

يقع Graft بين الوكيل ونظام الملفات ويفرض قاعدة بسيطة: **أعد الحد الأدنى من العرض الصحيح هيكليًا**.

- ملف صغير؟ المحتوى الكامل.
- ملف كبير؟ مخطط هيكلي — أسماء الدوال، والتوقيعات، ونطاقات الأسطر. يمكن للوكيل التعمق بقراءة نطاق محدد إذا احتاج إلى جسم دالة بعينها.
- ملف ثنائي أو سري أو ملف قفل؟ رفض قاطع مع رمز سبب قابل للقراءة آليًا وبديل مقترح.

تحمل استجابات الأدوات إيصالات: البايتات المستهلكة، والبايتات التي تم تجنبها، وعمق الجلسة، وقرار السياسة. يمكن للوكلاء تنظيم أنفسهم. ويمكن للمشغلين التدقيق.

---

## لماذا Graft؟

- **مخططات مدعومة بمحلل نحوي.** تأتي المخططات من أشجار AST الخاصة بـ Tree-Sitter، لا من مسح الأسطر بطرق تقريبية. توقيعات الدوال وهرميات الأصناف وجداول القفز دقيقة هيكليًا عبر JavaScript وTypeScript وRust وPython وGo وGraphQL وJSON وTOML وYAML وMarkdown وغيرها.

- **عقود قابلة للقراءة آليًا.** تحمل استجابات الأدوات بيانات وصفية `_schema` ذات إصدارات وإيصالات قرار. يستدل الوكلاء على النتائج دون كشط النصوص. تراكم الإيصالات إحصاءات الجلسة التراكمية ليعرف الوكلاء متى يستنزفون ميزانيتهم.

- **ذاكرة هيكلية عبر تاريخ Git.** ‏WARP (Structural Worldline Memory) هي طبقة التاريخ الهيكلي الحالية المدعومة بـ git-warp. استعلم عما تغيّر هيكليًا — أي الرموز أُضيفت أو حُذفت أو أُعيدت تسميتها — دون إلقاء الشيفرة المصدرية في سياق الوكيل. يتجه Graft نحو حدّ `StructuralReadingPort` كي يصبح Echo الركيزة الأساسية للتاريخ السببي بعد إثبات التكافؤ.

- **حوكمة الجلسة.** يراقب `GovernorTracker` الأنماط المضادة: حلقات الأدوات الجامحة، والقراءات الكبيرة في أواخر الجلسة، والتخبط بين التحرير وbash. تظهر إشارات الإنذار في الإيصالات حتى يتمكن الوكلاء والمشغلون من التصرف قبل نفاد السياق.

- **خدمة خلفية بمستوى صناعي.** يدير وقت تشغيل محلي لنفس المستخدم التفويض عبر مستودعات متعددة، والمراقبين الدائمين، ومجمّعات العمال المشتركة. تبقى سياقات WARP دافئة ضمن مسارات المستودع وشجرة العمل والفاعل المحددة بدقة، بينما تُبقي المستودعات الجانبية العارية الرسم البياني العامل لكل وكيل خارج المستودع المصدر وخارج مسار كل وكيل آخر.

---

## ثلاث نقاط دخول رسمية

يعرض Graft قدراته عبر ثلاث نقاط دخول رسمية للمنتج: CLI وMCP وAPI. لـ MCP وقتا تشغيل: stdio محلي للمستودع لنسخة عمل واحدة، وstdio مدعوم بالخدمة الخلفية (daemon) للجلسات متعددة المستودعات.

### 1. CLI — سير عمل المشغل وتصحيح الأخطاء

```bash
npx @flyingrobots/graft read safe src/app.ts
npx @flyingrobots/graft struct since HEAD~3
npx @flyingrobots/graft struct dead-symbols --limit 20
npx @flyingrobots/graft symbol history createUser --path src/users.ts
npx @flyingrobots/graft review --base HEAD~1
npx @flyingrobots/graft review cooldown --pr 48
```

تطبع كل عملية CLI مخرجاتها ثم تنتهي، مما يبقي البرمجة النصية قابلة للتنبؤ. الأوامر التي تستخدم تاريخ WARP الهيكلي تحفظ رسمها البياني في مستودع جانبي خاص ومستقر لـ CLI، فيمكن للاستدعاءات اللاحقة إعادة استخدام ذلك التاريخ دون الكتابة في المستودع المصدر. هذا الاستقرار يعني مسار مشغل واحدًا لكل شجرة عمل: عمليات CLI المنفصلة ذات الاستدعاء الواحد في شجرة العمل نفسها تتشاركه عن قصد. أما الوكلاء المتوازيون الذين يحتاجون إلى تواريخ عمل معزولة فعليهم استخدام جلسات MCP منفصلة.

### 2. MCP — جلسات الوكلاء

#### stdio المحلي للمستودع

أبسط مسار لعمل الوكلاء على مستودع واحد. نسخة العمل الحالية هي المرجع. لا حاجة إلى ربط مساحة عمل.

```bash
npx @flyingrobots/graft serve
```

وجّه عميل MCP إلى هذه العملية. يتحدث Graft بروتوكول JSON-RPC عبر stdin/stdout. يكتشف الملف التنفيذي نفسه تلقائيًا stdio غير المتصل بـ TTY ويدخل وضع الخدمة — لذا يعمل `npx @flyingrobots/graft` بلا وسائط كخادم MCP عند توصيله بأنبوب.

#### stdio المدعوم بالخدمة الخلفية

وقت تشغيل دائم لنفس المستخدم للعمل الطويل أو متعدد المستودعات. تبقى سياقات WARP المحددة بالمستودع/شجرة العمل/الفاعل دافئة داخل الخدمة الخلفية، ويمكن للمراقبين الدائمين إبقاء التاريخ الهيكلي محدّثًا دون تخزين مراجع أو كائنات WARP في المستودع المصدر.

```bash
# Start the daemon explicitly
npx @flyingrobots/graft daemon

# Or let the stdio bridge auto-start/connect to the daemon
npx @flyingrobots/graft serve --runtime daemon
```

تبدأ جلسات الخدمة الخلفية غير مرتبطة. أقصر تدفق للوكيل هو:

1. استدعِ أداة مستودع موجَّهة مثل `safe_read` مع `cwd` صريح في أي مكان داخل شجرة عمل Git المستهدفة.
2. يحلّ Graft شجرة العمل الأساسية الحاوية ويفتحها بملف القدرات الافتراضي للخدمة الخلفية، ثم ينفذ الاستدعاء دون تغيير ربط مساحة العمل النشطة.
3. اختياريًا، استدعِ `workspace_list_opened` لفحص أشجار العمل المفتوحة.

عندما يتشارك عدة وكلاء جلسة MCP واحدة مدعومة بالخدمة الخلفية، يمكن لأدوات المستودع أن تحمل مسارها الصريح الخاص: مرّر `cwd` إلى `safe_read` أو
`file_outline` أو `read_range` أو `changed_since` أو `graft_diff` أو
`graft_since` أو `graft_map` أو `code_show` أو `code_find` أو `code_refs`
لفتح ذلك الاستدعاء وحلّه مقابل شجرة العمل المطلوبة دون تغيير مساحة العمل النشطة. عند غياب `cwd` يُستخدم الربط النشط، لذا تحتاج الجلسة غير المرتبطة إما إلى مسار صريح أو إلى فتح/ربط صريح أولاً.

استخدم `workspace_open` عندما تريد تفعيل شجرة عمل أو ضبط قدراتها. ولتحكم أدنى مستوى في مستوى التحكم، استخدم
`workspace_authorize` متبوعًا بـ `workspace_bind`.

استمرارية WARP حالة خاصة في مستودع جانبي، وليست حالة في المستودع المصدر. افتراضيًا، ينشئ Graft مستودعات عارية تحت
`~/.graft/graphs/<project>/<worktree>/<actor>/warp.git`، أو تحت
`$GRAFT_ROOT_PATH/graphs` عند تعيين هذا المتغير. تحمل أسماء المسارات المقروءة لواحق هوية، وتحصل أشجار العمل وجلسات MCP المنفصلة على مخازن رسوم بيانية منفصلة. وتفشل تجاوزات `graphRoot` المتقدمة بشكل مغلق إذا كانت فارغة، أو مستعارة عبر رابط رمزي، أو متداخلة مع شجرة العمل المصدر أو دليل Git المشترك.

راجع [docs/SETUP.md](./docs/SETUP.md) للتهيئة الخاصة بكل عميل وإعدادات مستوى التحكم في الخدمة الخلفية.

### 3. API — التكامل داخل العملية

ضمّن Graft مباشرة عندما تريد قراءات هيكلية أو بيانات نحوية دون تشغيل عملية فرعية أو المرور عبر نقل MCP.

**قراءات مستودع محكومة** (نفس فرض السياسة في MCP، بدون إيصالات):

```ts
import { createRepoWorkspace } from "@flyingrobots/graft";

const workspace = await createRepoWorkspace({ cwd: process.cwd() });
const result = await workspace.safeRead({ path: "src/app.ts" });
// result.projection: "content" | "outline" | "refused" | "cache_hit" | "diff"
```

**استدعاءات أدوات داخل العملية مع إيصالات** (سلوك MCP كامل، بلا عملية فرعية):

```ts
import { createRepoLocalGraft, callGraftTool } from "@flyingrobots/graft";

const graft = createRepoLocalGraft({ cwd: process.cwd() });
const outline = await callGraftTool(graft, "file_outline", { path: "src/app.ts" });
```

**تلوين نحوي أصيل للمحرر** (Tree-Sitter WASM، بلا إدخال/إخراج، مدرك لمنفذ العرض):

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
// bundle.syntax.spans — highlight ranges for the visible viewport only
```

تتولى `createProjectionBundle` دورة حياة مخزن WASM المؤقت داخليًا. استخدم `createStructuredBuffer` مباشرة إذا احتجت إلى الاحتفاظ بمخزن مؤقت عبر عمليات متعددة وإدارة `dispose()` بنفسك.

**جسر إسقاط Edict** (من مخزن `.edict` غير محفوظ إلى syntax/Core/Target IR):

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
// edict?.core and edict?.targetIr preserve available/blocked/failed slot truth.
```

يستدعي هذا الجسر واجهة CLI الخاصة بالإسقاط في Edict عبر JSONL على stdin. لا ينفّذ
Echo، ولا يقبل الحزم، ولا يتطلب وجود مخزن المحرر على القرص.
يمكن للمضيفين تمرير `language: "edict"` مع سجلّ للمخازن غير المحفوظة الاصطناعية
مثل ألسنة المحرر غير المعنونة. ويظل الحقن المباشر لـ `edictProjector`
مدعومًا للمضيفين أحاديي اللغة.

---

## البدء السريع

```bash
# 1. Bootstrap the repo: scaffold .graftignore, seed agent instructions
npx @flyingrobots/graft init --write-claude-hooks --write-codex-mcp

# 2. Start serving (repo-local stdio MCP)
npx @flyingrobots/graft serve
```

## المساهمة بشفافية علنية

للأخطاء وطلبات القدرات والأفكار، ابدأ من
[GitHub Issues](https://github.com/flyingrobots/graft/issues).
تلك القائمة هي الواجهة العامة للأولويات والنقاش. أما صرامة التنفيذ والتصميم الداخلية فلا تزال في
`docs/method/backlog/` و`docs/design/` كي تبقى التفاصيل حتمية للمساهمين.

---

## التوثيق

| المستند | ما يغطيه |
|----------|---------------|
| [Technical Teardown](./docs/TECHNICAL_TEARDOWN.md) | تعمق شامل من الصفر: نقاط الدخول، والمسارات الذهبية، ومخططات البيانات، ومحرك السياسات، وWARP، وحوكمة الجلسة، والمفاضلات |
| [Guide](./GUIDE.md) | التوجيه، والمسار السريع، وتهيئة الوكيل |
| [Setup Guide](./docs/SETUP.md) | إعداد MCP الخاص بكل عميل، وفتح مساحة العمل عند أول استدعاء، ووضعية مستوى التحكم في الخدمة الخلفية |
| [Advanced Guide](./ADVANCED_GUIDE.md) | داخليات خط المعالجة، وخطوط العالم (worldlines)، وآليات الخدمة الخلفية |
| [Architecture](./ARCHITECTURE.md) | المرجع الهيكلي المعتمد: Ports وAdapters وWARP |
| [Public API Contract](./docs/public-api.md) | سطح الاستيراد الجذري العام وفق semver وسياسة الاستقرار |
| [Three-Surface Capability Matrix](./docs/three-surface-capability-matrix.md) | خط الأساس لميزات API / CLI / MCP ووضعية التكافؤ بينها |
| [Repo Topology](./docs/repo-topology.md) | مواضع API وCLI وMCP والنواة في شجرة المصدر |
| [Security Model](./docs/strategy/security-model.md) | حدود الثقة للخدمة الخلفية لنفس المستخدم، والتفويض، وقابلية المراقبة |
| [Causal Provenance](./docs/strategy/causal-provenance.md) | جلسات النقل، ومساحات العمل السببية، والخيوط (strands)، وحقيقة التسليم |
| [North Star](./NORTHSTAR.md) | الموقع طويل الأمد في المكدس والاتجاه بشكل Continuum |
| [Vision](./docs/VISION.md) | المبادئ الأساسية والمهمة الواعية بالمصدر والأصل |
| [Method](./METHOD.md) | عقيدة العمل في المستودع وحلقة الدورة |
| [Issue visibility and backlog mapping](./docs/github-issues-mirroring.md) | فرز المشكلات العامة ومزامنة قائمة الأعمال الداخلية |

---

صُنع بدقة بواسطة [FLYING ROBOTS](https://github.com/flyingrobots)
