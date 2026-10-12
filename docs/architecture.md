# 阶段 0 · 技术架构设计与依赖版本建议

目标运行时：**Zotero 10.0.6**（Mozilla 140.17.0esr）。

---

## 1. 架构总览

```
┌─────────────────────────────── Zotero 主进程沙箱 ───────────────────────────────┐
│  bootstrap.js (XPI 根)                                                          │
│    install / startup / shutdown / uninstall                                     │
│    onMainWindowLoad / onMainWindowUnload                                        │
│         │ loadSubScript                                                         │
│         ▼                                                                       │
│  addon/content/scripts/deepseek-translator.js  ← esbuild 打包产物（唯一 JS 入口）│
│    index.ts → addon.ts(lifecycle) → hooks.ts                                    │
│                                                                                 │
│  ┌─ 集成层 integration ─────────────┐   ┌─ 领域层 core ──────────────────────┐  │
│  │ item-pane.ts  侧栏入口           │   │ translation-service.ts  编排       │  │
│  │ workspace-tab.ts 工作区宿主      │──▶│ text-segmenter.ts  分段             │  │
│  │ reader-selection.ts 划词         │   │ context-manager.ts 上下文           │  │
│  │ preferences-pane.ts 设置         │   │ task-queue.ts  全局队列/优先级      │  │
│  │ pdf/extractor.ts PDF 文本        │   │ error-handler.ts 分类/退避/重试     │  │
│  └──────────────────────────────────┘   │ cache-service.ts 缓存键与状态机     │  │
│                                         └──────────────┬──────────────────────┘  │
│  ┌─ 适配层 adapters ─────────────────┐   ┌─────────────▼──────────────────────┐  │
│  │ providers/translation-provider.ts │   │ storage/prefs-store.ts             │  │
│  │ providers/deepseek-provider.ts    │   │ storage/credential-store.ts        │  │
│  │ providers/openai-compatible.ts    │   │ storage/cache-store.ts (磁盘)      │  │
│  │ http/ztotero-http.ts 请求封装     │   └────────────────────────────────────┘  │
│  └───────────────────────────────────┘                                          │
│  ┌─ 展示层 ui-*（纯渲染，无业务规则）┐                                          │
│  │ ui/workspace-view.ts 双栏         │  ui/progress-view.ts 进度               │  │
│  │ ui/selection-popup.ts 划词弹窗    │  ui/styles.css                           │  │
│  └──────────────────────────────────┘                                          │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 分层纪律（对应需求 15 的禁止项）

| 层        | 允许依赖                          | 明令禁止                                                     |
| --------- | --------------------------------- | ------------------------------------------------------------ |
| UI 展示层 | 领域层的只读视图模型、事件回调    | 不得直接发 HTTP；不得读写缓存文件；不得碰 `Zotero.PDFWorker` |
| 领域层    | 适配层接口                        | 不得直接引用 `Zotero.HTTP`、不得引用 DOM                     |
| 适配层    | 平台 API（`Zotero.*`）、`IOUtils` | 不得依赖 UI                                                  |
| 集成层    | 领域层 + UI 层                    | 不得在回调中写业务规则                                       |

依赖方向单向：`integration → core → adapters`，UI 只被 integration 调用。**不允许循环依赖**；跨层通信统一通过 `core/events.ts` 中的类型化事件总线，而不是全局变量。

---

## 2. 目录结构（采用模板真实结构，不照搬需求建议目录）

模板的真实约束：TypeScript 源码在 `src/`，由 esbuild 打包为 **单个** `addon/content/scripts/<addonRef>.js`；`addon/` 是静态资源目录（会被原样拷入 XPI）。因此需求建议书里的 `addon/main.ts`、`addon/core/*.ts` 等位置与模板冲突，**按下列结构落地**：

```text
（仓库根 = 当前工作目录）
├── package.json                     # 含 config.addonName/ID/Ref/Instance/prefsPrefix
├── tsconfig.json
├── zotero-plugin.config.ts          # scaffold 配置（esbuild / prefs / test）
├── eslint.config.mjs
├── README.md
├── LICENSE
├── .gitignore
├── .github/workflows/ci.yml
├── addon/                           # 静态资源，原样进 XPI
│   ├── manifest.json                # 含 applications.zotero.{id,update_url,strict_min/max_version}
│   ├── bootstrap.js                 # 生命周期入口
│   ├── prefs.js                     # 默认偏好值（scaffold 会按 prefix 生成）
│   ├── content/
│   │   ├── preferences.xhtml        # 设置面板片段
│   │   ├── workspace.xhtml          # 工作区骨架（若采用浏览器嵌入方案）
│   │   ├── styles.css
│   │   └── icons/*.svg              # 侧栏 16/20、列表 48/96
│   └── locale/
│       ├── en-US/{mainWindow,preferences,workspace}.ftl
│       └── zh-CN/{mainWindow,preferences,workspace}.ftl
├── src/                             # TypeScript 源码（唯一编译入口 index.ts）
│   ├── index.ts
│   ├── addon.ts                     # 生命周期编排
│   ├── hooks.ts
│   ├── config.ts                    # 插件常量（ID/前缀/版本）
│   ├── core/
│   │   ├── types.ts                 # 唯一数据模型来源
│   │   ├── events.ts                # 类型化事件总线
│   │   ├── errors.ts                # 错误分类与 TranslationError
│   │   ├── logger.ts                # Zotero.debug 统一日志
│   │   ├── text-segmenter.ts
│   │   ├── context-manager.ts
│   │   ├── task-queue.ts
│   │   ├── translation-service.ts
│   │   ├── cache-service.ts
│   │   └── hash.ts
│   ├── adapters/
│   │   ├── translation-provider.ts   # provider 接口
│   │   ├── http-client.ts            # 基于 Zotero.HTTP.request 的封装
│   │   ├── deepseek-provider.ts
│   │   └── openai-compatible-provider.ts
│   ├── storage/
│   │   ├── prefs-store.ts
│   │   ├── credential-store.ts
│   │   └── cache-store.ts            # 磁盘持久化（原子写）
│   ├── integration/
│   │   ├── item-pane.ts
│   │   ├── workspace-host.ts         # 工作区宿主抽象（见决策 D1）
│   │   ├── reader-selection.ts
│   │   ├── pdf-extractor.ts
│   │   ├── menus.ts
│   │   └── notifier.ts
│   ├── ui/
│   │   ├── workspace-view.ts
│   │   ├── page-navigator.ts
│   │   ├── progress-view.ts
│   │   ├── selection-popup.ts
│   │   └── dom.ts                    # XUL/HTML 元素创建助手
│   └── prefs/
│       └── preferences.ts            # 设置面板脚本（保存/校验/连接测试/清缓存）
├── test/
│   ├── unit/*.test.ts
│   ├── fakes/                        # 假 provider / 假时钟 / 假存储
│   └── fixtures/
└── docs/
    ├── compatibility.md
    ├── api-compatibility.md
    ├── architecture.md
    ├── roadmap.md
    ├── risks.md
    ├── development.md（阶段 1 起补充）
    ├── testing.md（阶段 7）
    └── troubleshooting.md（阶段 6+）
```

---

## 3. 数据模型（`src/core/types.ts` 为唯一来源）

```ts
export type TranslationStatus =
  | "pending" // 待提取/待翻译
  | "extracting" // 提取中
  | "queued" // 等待翻译（已入队）
  | "translating" // 翻译中
  | "done"
  | "partial"
  | "failed"
  | "cancelled";

export interface AttachmentDoc {
  attachmentID: number; // Zotero item id
  libraryID: number;
  attachmentKey: string; // 库内稳定 key
  attachmentHash: string; // 用于判定 PDF 是否被替换
  pageCount: number;
  pageLabelSource: "none" | "pdf-label";
  extractedAt: number;
  segmenterVersion: number;
  status: TranslationStatus;
}

export interface PageRecord {
  attachmentID: number;
  pageIndex: number; // 0 基内部索引（唯一权威）
  displayLabel: string | null; // 用户可见标签（可能为空）
  text: string;
  textHash: string;
  segments: SegmentRecord[];
  status: TranslationStatus;
  doneCount: number;
  error: SerializedError | null;
  createdAt: number;
  updatedAt: number;
}

export interface SegmentRecord {
  segmentID: string; // 稳定 ID：`${attachmentID}:${pageIndex}:${ordinal}:${hash8}`
  attachmentID: number;
  pageIndex: number;
  ordinal: number;
  sourceText: string;
  sourceHash: string;
  targetText: string | null;
  status: TranslationStatus;
  attempts: number;
  errorCode: TranslationErrorCode | null;
  createdAt: number;
  updatedAt: number;
}

export interface TranslationRequest {
  segment: SegmentRecord;
  sourceLang: string | "auto";
  targetLang: string;
  context: ContextBundle; // 明确的参考上下文
  config: ProviderConfig;
  signal: CancellationSignal;
}

export interface TranslationResult {
  targetText: string;
  model: string;
  promptVersion: string;
  usage?: { promptTokens?: number; completionTokens?: number };
  finishReason: string | null; // 用于截断检测
  raw: unknown; // 仅调试，不落盘
}
```

规则：

- **禁止**在其它模块重新定义页面/片段结构；只允许从 `core/types.ts` 导入。
- `pageIndex` 永远是 0 基；任何需要显示的地方必须显式调用 `toDisplayLabel()` 转换；**不得**把 `pageIndex + 1` 直接写进业务逻辑的其它位置。

---

## 4. 缓存键设计（需求 9.2）

```ts
cacheKey = sha256(
  [
    attachmentKey,
    String(pageIndex),
    sourceTextHash, // 原文哈希（附件被替换即失效）
    sourceLang,
    targetLang,
    modelId,
    providerBaseUrl, // 更换服务商视为不同结果
    promptHash, // system prompt 内容哈希
    segmenterVersion,
    contextPolicyVersion, // 上下文策略版本
  ].join("\u241F"),
);
```

**失效策略（写入文档并实现）**

| 变化                  | 是否失效                        | 理由                 |
| --------------------- | ------------------------------- | -------------------- |
| API Key 变更          | 否                              | 不影响译文语义       |
| 模型 ID 变更          | 是                              | 译文来源变了         |
| base_url 变更         | 是                              | 可能是不同服务商     |
| system prompt 变更    | 是                              | 直接影响输出         |
| 目标语言 / 源语言变更 | 是                              | 直接影响输出         |
| 分段大小变更          | 是（按 `segmenterVersion`）     | 片段边界变了         |
| 上下文策略变更        | 是（按 `contextPolicyVersion`） | 影响连贯性           |
| 原文哈希变化          | 是                              | 附件被替换或页码错位 |
| 参考文献翻译开关      | 是                              | 影响该页是否翻译     |

划词缓存使用**独立命名空间**（前缀 `sel:`），键为 `sha256(selectedText + sourceLang + targetLang + modelId + promptHash)`。

**存储布局（第一版）**

```
<dataDir>/deepseek-translator/
├── index.json                     # 附件索引：attachmentKey → {hash, pages, updatedAt}
└── <attachmentKey>/
    └── page-<pageIndex>.json      # 单页一文件：原子写（tmp → rename）
```

原子写：`IOUtils.write(tmp)` → `IOUtils.move(tmp, final, { noOverwrite:false })`；损坏 JSON 一律丢弃并记录 `cache_corrupt` 日志，绝不因缓存损坏阻断翻译。

---

## 5. 翻译流水线

```
用户点击「翻译此页」
      │
      ├─ cache-service.get(pageKey) ──命中──▶ 直接渲染，记录 cache_hit
      │
      └─ 未命中 → task-queue.enqueue({priority: CURRENT_PAGE})
                        │
                        ▼
              pdf-extractor（若尚未提取）→ 分页文本
                        ▼
              text-segmenter → SegmentRecord[]
                        ▼
              context-manager.build(segment) → ContextBundle
                        ▼
              translation-service.translate(segment)
                        │
                        ├─ http-client（超时/取消/响应校验）
                        └─ deepseek-provider（解析/错误映射）
                        ▼
              cache-service.commit()  // 仅完整且通过校验的译文
                        ▼
              events.emit('segment:updated') → workspace-view 增量重绘
```

### 队列优先级（需求 6.2 / 八）

| 优先级    | 来源                   | 说明                   |
| --------- | ---------------------- | ---------------------- |
| 0（最高） | 用户主动「翻译当前页」 | 抢占式入队             |
| 1         | 划词翻译               | 单片段，避免被长页阻塞 |
| 2         | 当前页的剩余片段       | 同页内保持顺序         |
| 3         | 预翻译（当前页 ±N）    | N 可配置，默认 2       |
| 4         | 用户手动指定的其它页   |                        |

单一全局队列 + 全局并发上限（默认 3，可配置 1–10）。**禁止**每页各建一个并发池。队列元素去重键 = `cacheKey`，重复提交直接返回既有任务 Promise。

---

## 6. 关键设计决策

### D1 · 工作区宿主（对应需求 3.2）

- **首选**：`Zotero_Tabs.add({ id: 'dsat-<attachmentID>', type: 'deepseek-translator', title, data, select: true, onClose })`，使用返回的 `container` 挂载我们的双栏视图。
- **但**该 API 是内部接口 → 用 `integration/workspace-host.ts` 抽象成接口：

```ts
interface WorkspaceHost {
  open(attachmentID: number, title: string): Promise<void>;
  focus(attachmentID: number): boolean; // 已存在则激活
  close(attachmentID: number): void;
  closeAll(): void;
}
```

- 已存在的 `attachmentID` 走 `focus()`，实现「同一 PDF 只对应一个工作区」；不同附件各自独立。
- 备选实现（阶段 2 若首选失败）：`TabHostByBrowserInSection`（在条目面板 section 的 `bodyXHTML` 内嵌 `<browser>`）或 `TabHostByWindow`（独立窗口）。切换实现只需替换该文件。
- 工作区生命周期策略（需求要求「明确、可配置」）：默认 **closing workspace keeps background tasks running**，由设置项 `workspaceClosePolicy = 'continue' | 'pause' | 'cancel'` 控制，默认 `'continue'`。

### D2 · 不使用 OpenAI 官方 SDK，自建 HTTP provider

理由（需求 7.1 要求评估并记录）：

1. Zotero 插件运行在 Gecko 沙箱中，`openai` npm 包面向 Node/浏览器环境，会引入 Node 专用模块与打包负担；
2. 我们只需要 OpenAI 兼容的 `POST /chat/completions` 一个端点，协议简单；
3. 需要精细控制超时、取消、重试、响应校验与 `Retry-After`，直接使用 `Zotero.HTTP.request` 更可控；
4. DeepSeek 官方文档的 Node 示例本身也只是「OpenAI SDK + base_url」，说明协议完全兼容，自建等价。

→ 实现 `DeepSeekProvider` 与 `OpenAiCompatibleProvider` 共用同一 `HttpClient`，业务层只依赖 `TranslationProvider` 接口。

### D3 · 逐页文本获取：主方案 + 校验 + 兜底

1. 主方案：`Zotero.PDFWorker.getFullText(itemID)` → 按 `\f` 切分。
2. 校验：`pages.length === totalPages && extractedPages === totalPages`；逐页统计空文本比例。
3. 空文本比例 > 阈值（如 60%）→ 判定为「无法提取文本的 PDF」，明确提示用户（可能是扫描件），**不进入翻译流程**。
4. 校验失败 → 降级为「整篇单页模式」（不做逐页断言，UI 明确标注降级），并记录诊断日志。
5. 兜底方案（阶段 2 视情况）：阅读器内部 pdf.js 按页提取（内部 API，需版本探测）。

### D4 · 重试与取消完全自控

- `Zotero.HTTP.request` 传 `errorDelayMax: 0` 关闭框架内置重试，`noRetryOnThrottle: true`，重试逻辑全部收进 `core/error-handler.ts`。
- 退避：`base * 2^n + jitter`，上限 30s；`429` / `503` 若带 `Retry-After`（秒或 HTTP 日期）则在合理范围（≤ 60s）内遵循。
- 可重试：`429`、`5xx`、网络错误、超时、空响应。**不可重试**：`400`、`401`、`402`、`403`、`422`（配置/认证/余额/参数类错误，反复重试只浪费时间与额度）。
- 取消：`cancellerReceiver` 提供的取消函数登记进 `CancellationSignal`；同时用「任务 ID + 状态校验」防止迟到响应污染（需求 八.7）。

### D5 · DeepSeek 默认关闭思考模式

- DeepSeek 文档确认思考模式**默认开启**，且 `reasoning_effort` 默认 `high`。
- 学术翻译是确定性转换任务，思考模式会显著增加输出 token（计入计费）与首字延迟。
- 决策：默认发送 `thinking: { type: "disabled" }`；在设置面板提供「启用思考模式」开关与 `reasoning_effort` 选择，并在 UI 说明其成本影响。
- 该行为必须写入 `promptVersion`/请求指纹（思考模式不同 → 结果可能不同 → 缓存键需包含 `thinking` 标志）。

### D6 · 日志与脱敏

- 统一 `core/logger.ts`，模块前缀 + 级别（`error/warn/info/debug`），全部走 `Zotero.debug`。
- 强制脱敏：`Authorization`、任何匹配 `sk-...` 的串、请求体在 `debug` 级别也只记录长度与前 80 字符摘要。
- 单元测试对 logger 输出做断言（不能出现 key、不能出现完整正文）。

### D7 · 工作区左栏改为渲染真实 PDF 页面（取代原"纯文本左栏"）

**背景**：用户反馈左侧不应是重新排版的提取文本，而应是 PDF 的真实版面。

**核验到的限制**（Zotero 10 源码）：

- `Zotero.PDFWorker` 没有 page render，也没有按页文字框；worker 内部虽有 `getPages` / `renderArea`，但未注册为可调用的 action。
- 把 PDF 文件 URL 交给 `<browser>` 不会渲染（实测 `currentURI=about:blank`，Zotero 未启用 Firefox 的 `resource://pdf.js` 查看器）。

**决策**：把 **pdf.js 作为静态资源随插件分发**，在需要时用
`ChromeUtils.importESModule()` 按需加载，而不是打进主 bundle。

理由：主 bundle 由 bootstrap 在启动时立即加载；把 1.7 MB 的 pdf.js 放进去会拖慢每一次 Zotero 启动。按需加载后主脚本仍约 146 KB，只有打开工作区时才付出代价（安装包 0.53 MB，因为压缩率高）。

**版本选择**：`pdfjs-dist` **4.x**（当前 4.10.38）。5.x 在渲染时依赖 `Map.prototype.getOrInsertComputed`，Firefox 140 没有该方法，实测报
`TypeError: … getOrInsertComputed is not a function`。

**踩过的坑（都已固化在代码里，勿重复尝试）**：

1. `legacy/` 构建带 core-js polyfill，在特权沙箱里 patch 全局会抛
   `can't redefine non-configurable property "filter"`；必须用 `build/`（现代构建）。
2. `ChromeUtils.importESModule()` 加载的模块运行在**它自己的模块全局**里，与插件沙箱全局不是同一个；在沙箱上设 `navigator` / `document` 对 pdf.js 无效。必须在被导入模块的同级全局里设置，因此有 `addon/content/vendor/dsat-pdfjs-env.mjs` + `dsat-pdfjs-boot.mjs` 这一对引导模块。
3. 插件模块**不能** import Firefox 内部模块（`resource://gre/modules/Services.sys.mjs` 报 "Failed to load"），只能用作用域里已有的 `Zotero` / `Services` 全局。
4. 特权沙箱里没有可依赖的 Worker URL，因此使用 pdf.js 的 "fake worker" 路径（主线程解析）。
5. 插件沙箱**没有 `ResizeObserver`**，窗口尺寸变化用 window 的 `resize` 事件处理。
6. **字体必须走"路径渲染"**：pdf.js 默认用 `document.fonts` 安装 PDF 内嵌字体，而它在自己的模块全局里只有一个没有浏览上下文的 inert document，结果整页文字变成错误字形（版面正确、文字全是乱码）。把主窗口的 FontFaceSet 共享给它同样不行——画布属于另一个 document，字体不生效。最终用 `getDocument({ disableFontFace: true })`，让 pdf.js 用内嵌字形轮廓直接画路径：慢一点，但任何环境下都正确。

---

## 7. 依赖版本建议

### 7.1 运行时依赖

| 包                      | 建议版本 | 说明                                                                                                                                                                                                               |
| ----------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `zotero-plugin-toolkit` | `^6.0.0` | 只使用 `UI` / `ProgressWindow` / `Patch` / `LargePrefObject` 等工具；**不依赖它做 ItemPane / Preferences / Reader 注册**（这些用 Zotero 官方 API）。若阶段 1 发现 6.0.0 与 Zotero 10 有冲突，回退到 `5.1.4` 并记录 |

> 说明：模板默认写 `^5.1.0-beta.13`，我们升级到 6.0.0（2026-10-03 发布，晚于 Zotero 10 发布）。这是一次**需要实测**的升级，不是想当然。

### 7.2 开发依赖

| 包                                        | 建议版本 | 说明                                                                     |
| ----------------------------------------- | -------- | ------------------------------------------------------------------------ |
| `zotero-plugin-scaffold`                  | `^0.9.2` | build / serve / test / release                                           |
| `zotero-types`                            | `^4.1.3` | TS 类型；`Zotero.PDFWorker` 为 `any`，需在 `typings/` 中自行补充精确声明 |
| `typescript`                              | `^5.9.3` |                                                                          |
| `eslint` + `@zotero-plugin/eslint-config` | 模板默认 |                                                                          |
| `prettier`                                | `^3.7.4` |                                                                          |
| `mocha` / `chai` / `@types/*`             | 模板默认 | 单元测试                                                                 |
| `@types/node`                             | `^24.x`  | 仅用于测试与构建脚本                                                     |

### 7.3 不引入的依赖（并说明原因）

| 候选                                    | 决定       | 原因                                                                             |
| --------------------------------------- | ---------- | -------------------------------------------------------------------------------- |
| `openai` SDK                            | **不引入** | 见决策 D2                                                                        |
| 额外 PDF 解析库（pdfjs-dist / pdf-lib） | **不引入** | Zotero 10 自带 `PDFWorker` 与 pdf.js；额外引入会显著增加体积并可能与内置版本冲突 |
| `better-sqlite3` / 任何原生模块         | **不引入** | 无法在 Gecko 沙箱中加载；第一版用 JSON 文件缓存                                  |
| 任何 CDN 资源                           | **不引入** | 需求 14 明确禁止                                                                 |

### 7.4 插件标识建议

| 字段                 | 建议值                                                                             |
| -------------------- | ---------------------------------------------------------------------------------- |
| `addonName`          | `DeepSeek Academic Translator`                                                     |
| `addonID`            | `deepseek-academic-translator@zotero-plugin.local`（若发布需换成自有域名命名空间） |
| `addonRef`           | `deepseek-translator`                                                              |
| `addonInstance`      | `DeepSeekTranslator`                                                               |
| `prefsPrefix`        | `extensions.zotero.deepseek-translator`                                            |
| `strict_min_version` | `10.0`                                                                             |
| `strict_max_version` | `10.0.*`                                                                           |

---

## 8. 设置项落位（需求 12.2 → prefs 键）

全部键位于 `extensions.zotero.deepseek-translator.` 之下（`prefsPrefix` 由 scaffold 生成）。API Key 单独处理：**不存明文到 prefs**，只存 `Zotero.OSKeyStore.encrypt()` 返回的 `oskv1:` 密文。

| 分组 | 键                                     | 默认值                     | 校验                              |
| ---- | -------------------------------------- | -------------------------- | --------------------------------- |
| API  | `api.baseUrl`                          | `https://api.deepseek.com` | 必须是 http(s) URL                |
| API  | `api.model`                            | `deepseek-flash`           | 枚举或非空字符串                  |
| API  | `api.customModelId`                    | `""`                       | 选 `custom` 时必填                |
| API  | `api.keyCiphertext`                    | `""`                       | 不出现在普通 UI 文本框的 value 中 |
| 翻译 | `translate.targetLang`                 | `zh-CN`                    | 枚举                              |
| 翻译 | `translate.sourceLang`                 | `auto`                     | 枚举                              |
| 翻译 | `translate.systemPrompt`               | 内置默认                   | 非空；修改时 UI 提示缓存失效      |
| 翻译 | `translate.translateReferences`        | `false`                    | 布尔                              |
| 翻译 | `translate.thinkingEnabled`            | `false`                    | 布尔                              |
| 翻译 | `translate.reasoningEffort`            | `high`                     | 枚举；仅思考模式开启时有效        |
| 性能 | `perf.preTranslateRadius`              | `2`                        | 0–10 整数                         |
| 性能 | `perf.concurrency`                     | `3`                        | 1–10 整数                         |
| 性能 | `perf.timeoutMs`                       | `30000`                    | 5000–300000                       |
| 性能 | `perf.maxRetries`                      | `3`                        | 0–8                               |
| 性能 | `perf.segmentMaxChars`                 | `1200`                     | 200–4000                          |
| 性能 | `perf.contextMaxChars`                 | `2000`                     | 0–8000                            |
| 划词 | `selection.enabled`                    | `true`                     | 布尔                              |
| 划词 | `selection.maxChars`                   | `2000`                     | 50–10000                          |
| 划词 | `selection.popupClosePolicy`           | `click-outside`            | 枚举                              |
| 划词 | `selection.autoTranslateSameSelection` | `false`                    | 布尔                              |
| 缓存 | `cache.enabled`                        | `true`                     | 布尔                              |
| 缓存 | `cache.workspaceClosePolicy`           | `continue`                 | 枚举                              |
| 缓存 | `cache.invalidateOnModelChange`        | `true`                     | 布尔                              |

所有数值输入在渲染后立即校验，非法值给出可读提示并阻止保存（需求 12.2 末段）。
