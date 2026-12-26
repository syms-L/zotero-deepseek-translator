# 阶段 0 · 关键 API 对照表

> **历史文档（2026-10-23 标注）：** 本文描述阶段 0 的计划和当时待验证的 API，
> 不代表 1.0 的当前验证状态。当前实现和边界见
> [current-status.md](current-status.md)。

所有条目均基于 Zotero `10.0` 分支源码（等价 10.0.6）与官方开发文档。

**来源分类**

- **官方公开 API**：出现在官方插件开发文档中，且 Zotero 明确鼓励插件使用。
- **官方内部 API**：存在于官方源码，但未在插件开发文档中承诺；可用性随版本变化的概率更高。
- **工具库**：来自 `zotero-plugin-toolkit` 等第三方库。

---

## 汇总表

| #   | 接口                                         | 是否存在         | 来源                      | 运行上下文                   | 自动清理            | 稳定性 |
| --- | -------------------------------------------- | ---------------- | ------------------------- | ---------------------------- | ------------------- | ------ |
| 1   | `Zotero.ItemPaneManager.registerSection`     | 是               | 官方公开 API              | 任意（作用于主窗口条目面板） | 是（按 `pluginID`） | 高     |
| 2   | `Zotero.PreferencePanes.register`            | 是               | 官方公开 API              | 任意                         | 是（按 `pluginID`） | 高     |
| 3   | `Zotero.Reader.registerEventListener`        | 是               | 官方公开 API              | 任意（读取器内事件转发）     | 是（按 `pluginID`） | 高     |
| 4   | `Zotero_Tabs.add`                            | 是               | **官方内部 API**          | 主窗口全局                   | 否（需自行关闭）    | 中     |
| 5   | `Zotero.PDFWorker.getFullText`               | 是               | 官方内部 API              | 任意                         | 不涉及              | 中     |
| 6   | `Zotero.PDFWorker.getStructuredDocumentText` | 是               | 官方内部 API              | 任意                         | 不涉及              | 中     |
| 7   | `Zotero.HTTP.request`                        | 是               | 官方内部 API（广泛使用）  | 任意                         | 不涉及              | 中高   |
| 8   | `Zotero.OSKeyStore.encrypt/decrypt`          | 是（**仅 10+**） | 官方内部 API              | 任意                         | 不涉及              | 中     |
| 9   | `Zotero.Prefs.get/set/registerObserver`      | 是               | 官方公开 API              | 任意                         | 需自行注销 observer | 高     |
| 10  | `Zotero.DataDirectory.getSubdirectory`       | 是               | 官方内部 API              | 任意                         | 不涉及              | 中高   |
| 11  | `Zotero.MenuManager.registerMenu`            | 是               | 官方公开 API（Zotero 8+） | 任意                         | 是（Zotero 10 起）  | 高     |
| 12  | `Zotero.Notifier.registerObserver`           | 是               | 官方公开 API              | 任意                         | 否（需自行注销）    | 高     |
| 13  | 插件 FTL 本地化（`locale/<locale>/*.ftl`）   | 是               | 官方公开机制              | 任意                         | 自动协调            | 高     |

---

## 1. `Zotero.ItemPaneManager.registerSection`（侧边栏入口）

- **来源**：官方公开 API（《Zotero 7 for Developers》「Custom Item Pane Sections」）。
- **源码**：`chrome/content/zotero/xpcom/pluginAPI/itemPaneManager.js`（`Zotero.ItemPaneManager = { registerSection, unregisterSection, registerInfoRow, … }`）。
- **签名**：

```ts
Zotero.ItemPaneManager.registerSection(options): string | false
Zotero.ItemPaneManager.unregisterSection(paneID: string): boolean
```

**options 字段（据源码 JSDoc 逐项核对）**

| 字段             | 必需   | 说明                                                                          |
| ---------------- | ------ | ----------------------------------------------------------------------------- |
| `paneID`         | 是     | 唯一 pane ID                                                                  |
| `pluginID`       | 是     | 插件禁用/卸载时按此自动移除该 section                                         |
| `header`         | 是     | `{ l10nID, l10nArgs?, icon, darkIcon? }`，图标建议 16×16                      |
| `sidenav`        | 是     | `{ l10nID, l10nArgs?, icon, darkIcon? }`，图标建议 20×20，`l10nID` 为 tooltip |
| `bodyXHTML`      | 否     | pane body 的 `innerHTML`，默认 XUL 命名空间                                   |
| `onInit`         | 否     | 初始化（同步，不可渲染）                                                      |
| `onDestroy`      | 否     | 销毁（同步，释放资源）                                                        |
| `onItemChange`   | 否     | 目标条目变化，用 `setEnabled()` 决定是否可用（同步，不得渲染）                |
| `onRender`       | **是** | 初次渲染（**必须同步**，不可 async）                                          |
| `onAsyncRender`  | 否     | 异步渲染（耗时操作放这里）                                                    |
| `onToggle`       | 否     | section 折叠/展开                                                             |
| `sectionButtons` | 否     | 标题栏按钮                                                                    |

- **调用时机**：插件 `startup()` 中注册（`Zotero` 已完成初始化）。同一 `paneID` 重复注册会被拒绝并 `warn`（`PluginAPIBase._validate` 检查 `mainOptions` 唯一性），因此「不重复注册图标」由框架层面兜底，但我们要额外做幂等保护。
- **清理**：`PluginAPIBase._addPluginShutdownObserver()` 注册了 `Zotero.Plugins.addObserver({ shutdown })`，插件停用时按 `pluginID` 自动注销。我们仍应在 `shutdown()` 显式调用 `unregisterSection`（幂等），并在 `onDestroy` 中解绑自己的 notifier。
- **可用性约束（重要）**：`onItemChange` 中通过 `setEnabled(...)` 控制可用性。本项目需求是「只在适用的条目或附件上下文中提供有效操作」，因此实现为：选中普通条目且存在 PDF 子附件 → 启用；选中 PDF 附件 → 启用；其他（笔记、无 PDF 条目）→ 禁用并给出提示。
- **变更风险**：低—中。该 API 自 Zotero 7 引入，Zotero 8/9/10 均保留；参数为纯数据对象，向后兼容性较好。

---

## 2. `Zotero.PreferencePanes.register`（设置面板）

- **来源**：官方公开 API（《Zotero 7 for Developers》，示例 Make It Red）。
- **源码**：`chrome/content/zotero/xpcom/preferencePanes.js`。
- **签名**：

```ts
Zotero.PreferencePanes.register(options): Promise<string>   // 解析为 pane id
Zotero.PreferencePanes.unregister(id: string): void
```

| 字段          | 必需 | 说明                                                                                                                        |
| ------------- | ---- | --------------------------------------------------------------------------------------------------------------------------- |
| `pluginID`    | 是   | 缺失或 `src` 缺失会直接抛错                                                                                                 |
| `src`         | 是   | **XHTML 片段**（不是完整文档，不能有 `<!DOCTYPE>`），默认命名空间为 XUL，HTML 标签写 `html:` 前缀；可写相对插件根目录的路径 |
| `id`          | 否   | 唯一；未提供则自动生成 `plugin-pane-<random>-<pluginID>`                                                                    |
| `parent`      | 否   | 指定父 pane（此时不在侧栏显示）                                                                                             |
| `label`       | 否   | 侧栏显示名；未提供则用插件名                                                                                                |
| `image`       | 否   | 侧栏图标；未提供则用清单中的插件图标（24px）                                                                                |
| `scripts`     | 否   | 与 pane 一起加载的脚本 URI 数组                                                                                             |
| `stylesheets` | 否   | 与 pane 一起加载的样式 URI 数组                                                                                             |
| `helpURL`     | 否   | 显示帮助按钮                                                                                                                |

**必须遵守的框架规则（源码/文档明确写明）**

1. 直接绑定：`<html:input type="text" preference="extensions.zotero.<插件前缀>.xxx"/>`，不再使用 `<preference>` 标签；取值一律 `Zotero.Prefs.get()`。
2. 搜索：**面板内全部文本默认可搜索**；需要为按钮类元素补充关键词时，设置 `data-search-strings-raw` 为逗号分隔字符串。这正是需求 12.3 要用的机制（不是无效字段）。
3. 结构：把 pane 组织成若干顶层 `<groupbox>` 可优化搜索结果组织。
4. `class` / `id` / `data-l10n-id` 必须加插件前缀，避免与其他插件冲突。
5. 保存/刷新：`_refreshPreferences()` 会对已打开的设置窗口执行 `window.location.reload()`，因此**面板脚本必须能在每次加载时重新初始化**，不能依赖跨加载的全局变量。
6. Zotero 8 起每个 preferences pane 运行在**独立全局作用域**，共享变量需显式挂到 `window`。

- **清理**：`Zotero.Plugins` shutdown 时自动注销（`_addPluginShutdownObserver`），仍会显式 `unregister`。
- **变更风险**：低—中。

---

## 3. `Zotero.Reader.registerEventListener`（划词翻译）

- **来源**：官方公开 API（《Zotero 7 for Developers》「Custom Reader Event Handlers」）。
- **源码**：`chrome/content/zotero/xpcom/reader.js`；事件派发方在官方子模块 `zotero/reader`。
- **签名**：

```ts
Zotero.Reader.registerEventListener(
  type: ReaderEventType,
  handler: (event: { reader, doc, params, append }) => void,
  pluginID?: string
): void
Zotero.Reader.unregisterEventListener(type, handler): void
```

**事件类型（源码 typedef 全量）**：`renderTextSelectionPopup`、`renderSidebarAnnotationHeader`、`renderToolbar`、`createColorContextMenu`、`createViewContextMenu`、`createAnnotationContextMenu`、`createThumbnailContextMenu`、`createSelectorContextMenu`。

**`renderTextSelectionPopup` 的真实触发链路（已读源码确认，非猜测）**

1. 阅读器 React UI 渲染 `<CustomSections type="TextSelectionPopup" annotation={...} />`；
2. `zotero/reader` 的 `src/common/components/common/custom-sections.js` 执行：
   `new CustomEvent('customEvent', { detail: { type: 'render' + type, doc, append, params: props } })` 并 `window.dispatchEvent`；
3. 父进程 `reader.js` 的 `_customEventHandler` 拿到 `event.detail.wrappedJSObject`，把 `append` 包成 `cloneInto` 版本，**补上 `data.reader = this`**，再调用 `Zotero.Reader._dispatchEvent(data)`；
4. `_dispatchEvent` 遍历已注册监听器并调用 `handler(event)`。

**结论**：`renderTextSelectionPopup` 是**官方公开的事件类型**，不是某个第三方插件的私有事件；需求中「如果该名称只是其他项目的内部事件，不得当成官方接口」这一条核对通过。

**关键约束**：`append` 必须在事件回调内**同步**调用（`zotero/reader` 源码对延迟调用直接抛 `Append must be called directly and synchronously in the event`）。因此「显示加载中 → 异步填充译文」的做法是：先同步 `append(container)` 注入占位节点，之后再异步修改该节点的 `textContent`（官方文档示例即为此写法）。

**params 内容**：来自 reader 的 selection popup props，包含 `annotation`（含 `.text`）、`rect`、`anchorPoint`、`preferTop`、`preferLeft`、`textSelectionAnnotationMode` 等。`doc` 为**阅读器 iframe 的 document**，跨沙箱操作需注意 wrapper。

- **清理**：`Zotero.Reader` 在构造时注册了 `Zotero.Plugins.addObserver({ shutdown })` → `_unregisterEventListenerByPluginID(pluginID)`，插件停用自动移除。
- **变更风险**：低—中（公开 API），但 `params` 的具体字段属于实现细节，需在阶段 5 实测。

### 3.1 当前混合布局使用的内部 Reader 边界

- `Zotero.Reader.open/getByTabID` 与阅读器事件是公开接口；译文右栏还需要访问
  `ReaderInstance._tabContainer`、`_internalReader`、活动 PDF view 的
  `PDFViewerApplication.eventBus`，这些属于 Zotero 内部实现。
- 所有内部访问集中在 `src/integration/reader-hybrid.ts`。其他模块只接收 0 基
  `pageIndex` 与归一化滚动比例，不接触 Reader DOM 或 event bus。
- 已知内部锚点为空、browser 加载超时或标签关闭时，适配器销毁右栏并允许调用方
  回退到经典 `Zotero_Tabs` 工作区，不关闭或修改用户的原生 Reader。
- 该路线锁定 Zotero `10.0.*`。升级 Zotero 后必须重新核验 tab-content 子节点、
  `_iframeWindow.PDFViewerApplication` 和 Reader 工具栏事件。

---

## 4. `Zotero_Tabs.add`（翻译工作区标签页）

- **来源**：**官方内部 API**。定义在 `chrome/content/zotero/tabs.js`，形式为 `var Zotero_Tabs = new function (){...}`，是**主窗口的全局变量**（不是 `Zotero.*` 命名空间，也没有出现在官方插件开发文档中）。
- **签名（源码原文）**：

```js
Zotero_Tabs.add({
  id,
  type,
  data,
  title,
  index,
  select,
  onClose,
  preventJumpback,
});
// => { id: string, container: XULElement }
```

- 行为细节（源码核对）：
  - `id` 缺省为 `'tab-' + Zotero.Utilities.randomString()`；
  - `container` 是 `document.createXULElement('tab-content')`，被 append 到 `#tabs-deck`；
  - `index` 必须是 `> 0` 的整数；`select` 决定是否立即切换；
  - 触发 `Zotero.Notifier.trigger('add', 'tab', [id], ...)`；
  - `title` 为空且 `data.itemID` 存在时会自动异步取标题（`this.rename`）。
- **类型与 hook 机制**：`_loadableTypes = ['reader', 'note']`；`tabHooks` 为每个 `tabContentType` 提供 `load / getTitle / restoreState / refocus / undoClose / toggleAudio / moveToNewWindow / duplicate / focusFirst` 等 hook。**自定义 type 不会自动获得这些 hook**，因此我们必须在拿到 `container` 后自行挂载 DOM 并自行管理生命周期；标题需自己传 `title`。
- **清理**：`Zotero_Tabs.close(id)`；插件卸载时我们需遍历自己创建的 tab 并关闭。
- **风险**：**中—高**。这是内部接口，Zotero 10 的 tabs 已重构为 React 渲染（`components/tabBar.jsx`），未来版本可能调整 hook 或签名。因此架构上要做「可替换的工作区宿主」抽象（见 architecture.md 决策 D1），并准备两条备选路线：
  - 备选 A：在条目面板 section 的 `bodyXHTML` 内嵌 `<browser>`（官方示例确实这么用）承载工作区；
  - 备选 B：用独立 XUL 窗口（`Services.wm` / `window.openDialog`）承载工作区。
- **待验证**：真实环境中自定义 tab 的渲染、条目切换、标签关闭、重启恢复行为（阶段 2）。

---

## 5. PDF 文本提取

### 5.1 `Zotero.PDFWorker.getFullText`（第一版主方案）

```ts
Zotero.PDFWorker.getFullText(
  itemID: number,
  maxPages?: number | null,   // null = 全部页
  isPriority?: boolean,
  password?: string
): Promise<{ text: string, extractedPages: number, totalPages: number }>
```

- **来源**：官方内部 API（`xpcom/pdfWorker/manager.js`），Zotero 自身 Fulltext 索引就调用它（`xpcom/fulltext.js:indexPDF`）。
- **分页事实**：worker 端实现（`document-worker/src/pdf/index.js: getFulltext`）对每个页面 push 该页文本 + `'\n\n'`，**非末页再 push `'\f'`**。因此：
  `pageText[i] = text.split('\f')[i]`，且 `split('\f').length` 应等于 `extractedPages`。
  这是**实现细节**，不是公开契约，必须做一致性校验，失败时降级。
- **扫描件行为**：无文本层时返回空字符串（无异常），因此必须用「空文本比例」显式判定并提示用户（需求要求不得把空文本当作成功）。
- **worker 协议层**支持传 `pageIndexes` 数组，但 `Zotero.PDFWorker` 的公开包装只透传 `maxPages`，**无法直接按页调用**。

### 5.2 `Zotero.PDFWorker.getStructuredDocumentText`（备用/增强）

```ts
Zotero.PDFWorker.getStructuredDocumentText(itemID, {
  isPriority,
  password,
  onProgress,
});
// => Promise<{ buf: Uint8Array } | null>   结构化文档文本（压缩包），供 Reading Mode 使用
```

支持 PDF / EPUB / snapshot（`attachment.isPDFAttachment()` 等判定）。返回二进制 pack，不是纯文本数组；第一版不采用，仅记录为后续「结构化分段」的潜在增强来源。

### 5.3 阅读器内部 pdf.js（兜底方案）

`ReaderInstance` 是一个 `Proxy`，未定义属性会转发给 `_internalReader`（`reader.js` 构造函数原文）。因此可访问 `reader.getSelectionPosition()` 等内部方法，并可经 `reader._iframeWindow` 触达 reader 页面。**属于内部实现，跨沙箱且随 reader 版本变化**，只在主方案失效时使用，并必须做版本探测。

### 5.4 页码语义（需求 4.2）

已确认需要区分的三种值：① 内部 0 基页索引；② 物理页码（1 基，`index + 1`）；③ 文档印刷页码 / 标签——阅读器提供 `pageLabel` 相关能力（`_handleOpenPageLabelPopup`、`navigateToSDTPage` 等内部方法），而 Zotero 的 PDF 页码标签存在附件自身。**结论**：数据模型只保存 0 基索引 + 可选的显示标签字符串，禁止把三者混用一个字段。

---

## 6. 网络请求（`Zotero.HTTP.request`）

```ts
Zotero.HTTP.request(method, url, options): Promise<XMLHttpRequest>
```

与项目相关的 options（源码 JSDoc 原文核对）：

| option                                  | 说明                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| `body`                                  | POST 请求体                                                                          |
| `headers`                               | `Object` 或 `Headers`                                                                |
| `responseType`                          | XHR 响应类型                                                                         |
| `responseCharset`                       | 响应字符集                                                                           |
| `successCodes`                          | 视为成功的状态码数组；`false` 表示全部放行                                           |
| `anon`                                  | 匿名请求（不带全局 Cookie）                                                          |
| `userContextId`                         | 来自 `newCookieContext()` 的 Cookie 隔离 ID                                          |
| `timeout`                               | **默认 30000 ms**，0 表示不限                                                        |
| `cancellerReceiver`                     | 回调，收到一个「取消本次请求」的函数                                                 |
| `errorDelayIntervals` / `errorDelayMax` | **框架内置的 429/5xx 重试退避序列与上限**（`errorDelayMax` 默认 3600000，设 0 关闭） |
| `noRetryOnThrottle`                     | 429/503（带 `Retry-After`）不自动重试，改为抛 `UnexpectedStatusException` 交给调用方 |

**三个必须写进设计文档的结论**

1. **取消机制不是 `AbortSignal`**，而是 `cancellerReceiver` 回调（内部为 XHR `abort()`）。因此 provider 层要自定义 `AbortController` 风格 token，并在 `cancellerReceiver` 中把取消函数登记到任务上。
2. **框架自带 429/5xx 重试**。我们若再自行重试，会叠加成「重试的重试」，可能导致重复计费。设计上二选一：要么依赖框架（推荐，`errorDelayMax` 保持默认），要么设 `errorDelayMax: 0` 完全自己控制。**第一版选择后者**：设 `errorDelayMax: 0` 并把重试、退避、抖动、`Retry-After` 全部收敛到我们自己的 `error-handler` 模块，以便满足需求 7.4 对「重试次数含义明确、可测试」的要求（见 architecture.md 决策 D4）。
3. Zotero 10 中 `Zotero.CookieSandbox` 已移除，需要隔离 Cookie 时用 `Zotero.HTTP.newCookieContext()`。

---

## 7. 持久化与凭据

### 7.1 偏好设置

- `Zotero.Prefs.get(pref, global?)`、`Zotero.Prefs.set(...)`、`Zotero.Prefs.clear(pref, global?)`、`Zotero.Prefs.registerObserver(name, handler, global?)`。
- 默认值由 XPI 内 `prefs.js` 提供，模板通过 `build.prefs.prefix` 自动生成；Zotero 10 改为禁用脚本缓存加载，插件更新后默认值立即生效。
- 明文 prefs **不适合**存 API Key 本身（需求 11.1）。prefs 只存非敏感配置 + 加密后的密文。

### 7.2 插件数据目录

- `Zotero.DataDirectory.dir` 是数据目录根；`Zotero.DataDirectory.getSubdirectory(name, createIfMissing = false)` 返回其子目录路径（源码 `dataDirectory.js:1035`）。
- 推荐路径：`Zotero.DataDirectory.getSubdirectory('deepseek-translator', true)`。文件读写用 `IOUtils` / `PathUtils`（Zotero 7+ 官方推荐，`OS.File` 已移除）。
- **注意**：用户可以把数据目录放到同步盘或网络盘。缓存写入必须原子化（写临时文件 → rename），并对损坏缓存做安全降级。

### 7.3 API Key：`Zotero.OSKeyStore`（Zotero 10 新增，仅 10+）

```ts
Zotero.OSKeyStore.available: boolean
Zotero.OSKeyStore.isEncrypted(value): boolean          // 前缀 'oskv1:'
Zotero.OSKeyStore.encrypt(plaintext): Promise<string>  // 带前缀的密文；不可用时抛错
Zotero.OSKeyStore.decrypt(value): Promise<string>      // 未带前缀则原样返回（兼容历史明文）
Zotero.OSKeyStore.confirmUnencryptedFallback(): boolean // 询问用户是否接受明文回退
```

- 底层是 Mozilla 的 `OSKeyStore`，密钥来自平台原生存储：**macOS Keychain / Windows DPAPI / Linux libsecret**。这满足需求 11.2「必须考虑密钥如何保存、谁有权读取」。
- 源码注释明确说明：Linux 上若没有 Secret Service，可能不可用；官方自带 `confirmUnencryptedFallback()` 引导用户，并在失败时抛出可读错误。
- **版本约束**：`osKeyStore.js` 在 `8.0` / `9.0` 分支为 404，在 `10.0` / `main` 为 200。→ 使用它会把插件最低版本锁定在 Zotero 10，这与本项目目标一致；若日后要兼容 8/9，需要降级为「prefs 明文 + 明确告知用户」。
- **待验证**：插件沙箱能否直接访问 `Zotero.OSKeyStore`，以及 Windows 上的实际行为（阶段 6，需真实 Zotero）。

---

## 8. 其他用到的接口

| 接口                                                                                              | 用途                                                | 备注                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Zotero.MenuManager.registerMenu({ menuID, pluginID, target, menus })` / `unregisterMenu(menuID)` | 条目右键菜单「翻译此 PDF」                          | 官方公开 API（Zotero 8+）。`VALID_TARGETS` 含 `main/library/item`、`main/tab`、`sidenav/locate`、`itemPane/info/row` 等；Zotero 10 修复了关闭时 DOM 清理 |
| `Zotero.ItemTreeManager.registerColumn` / `unregisterColumn`                                      | 本项目**不使用**（无列表定制需求）                  | 仅记录                                                                                                                                                   |
| `Zotero.Notifier.registerObserver(cb, types, id)` / `unregisterObserver(id)`                      | 监听附件变化以失效缓存                              | 必须自行注销                                                                                                                                             |
| `Zotero.Plugins.addObserver({ shutdown })`                                                        | 兜底清理                                            | 官方用于插件停止时移除注册项                                                                                                                             |
| `Zotero.getMainWindows()`                                                                         | 遍历主窗口                                          | 多窗口场景                                                                                                                                               |
| `Zotero.ftl.addResourceIds([...])` / `removeResourceIds()`                                        | 把插件 FTL 加入 Zotero 字符串包（用于 undo 标签等） | Zotero 10 新增，非窗口 l10n                                                                                                                              |

---

## 9. 国际化机制（需求 13）

- **目录规则**（源码 `xpcom/plugins.js: registerLocales` 注释）：`[插件根]/locale/<locale>/<file>.ftl`，例如 `locale/zh-CN/deepseek-translator.ftl`。
- FTL 通过 XHTML 中的 `<linkset><html:link rel="localization" href="deepseek-translator.ftl"/></linkset>` 引入。
- Zotero 10 起：所有插件的 FTL 内容被合并进单一 `L10nFileSource`，并对每个 Zotero 语言给出**逐文件回退**（精确匹配 → 同语言 → `en-US` → 第一个可用），且 Zotero 10 之前「只提供非英文语言包就会对所有用户显示该语言」的缺陷已被修复。
- 窗口级 FTL 注入沿用模板方式：`win.MozXULElement.insertFTLIfNeeded('<addonRef>-mainWindow.ftl')`。
- **结论**：需求 13 的「缺少翻译键要有明确回退」由框架保证（回退到 `en-US`），我们只需保证 `en-US` 始终完整，并用自动化检查保证 `zh-CN` 键集合与 `en-US` 一致。
