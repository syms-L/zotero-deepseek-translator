# 阶段 0 · 主要风险及替代方案

等级说明：**可能性**（低/中/高）× **影响**（低/中/高）。

---

## 高风险（会直接影响能否交付，必须提前准备替代方案）

### R1 · `Zotero_Tabs.add` 是内部 API，Zotero 升级可能改变

- 可能性：中｜影响：高
- 事实：定义在 `chrome/content/zotero/tabs.js`，主窗口全局对象；Zotero 10 的标签栏已改为 React 渲染（`components/tabBar.jsx`）；官方插件文档从未提及它。
- 缓解：
  1. 用 `workspace-host.ts` 做接口隔离，业务代码只依赖 `open/focus/close/closeAll`；
  2. 启动时做能力探测（`typeof Zotero_Tabs?.add === 'function'`），失败即降级；
  3. 自建工作区时**不使用**内部 hook（`tabHooks` 只对 `reader`/`note` 生效），只使用 `container` 挂载自己的 DOM，减少对内部行为的依赖；
  4. 在 `onClose` 与插件 `shutdown` 中都做清理，避免残留 tab。
- 替代方案：
  - **A（首选备用）**：条目面板 section 内嵌 `<browser>`（官方 Make It Red / 模板示例确实使用 `bodyXHTML` + `<browser>`）；
  - **B**：独立 XUL 窗口承载双栏阅读器；
  - **C**：复用 Zotero 阅读器标签页的侧栏/上下文面板承载（若 Phase 2 实测可行）。

### R2 · 逐页文本提取依赖 `\f` 分页这一实现细节

- 可能性：中｜影响：高
- 事实：`Zotero.PDFWorker.getFullText` 只承诺 `{text, extractedPages, totalPages}`；`\f` 分隔来自 `document-worker` 的实现。若某页无文本、或文本被归一化，页数可能对不上。官方**没有**按页返回文本的公开 API。
- 缓解：
  1. 强一致性校验（`split('\f').length === extractedPages === totalPages`）；
  2. 校验失败自动降级为「整篇单页模式」并在 UI 明示，绝不静默错位；
  3. 空文本比例阈值判定扫描件；
  4. 用真实 PDF 矩阵（多栏/公式/双页/空页/扫描）做回归，结果写入 docs。
- 替代方案：阅读器内部 pdf.js 逐页 `getTextContent()`（内部 API，需版本探测）；或引入 `pdfjs-dist`（体积与版本冲突风险高，列为最后手段，需用户同意）。

### R3 · 模板与 toolkit 尚未声明支持 Zotero 10

- 可能性：中｜影响：中—高
- 事实：模板 v3.1.0 的 `addon/manifest.json` 仍写 `strict_max_version: "8.*"`；toolkit README 只声明支持到 Zotero 8；zotero-types 最新为 4.1.3（2026-07-24，早于 Zotero 10 发布）。
- 缓解：
  1. 阶段 1 就把「在 Zotero 10.0.6 中安装并启停」当作硬性验收项；
  2. 优先只用 Zotero 原生 API，toolkit 仅用于 UI 辅助，可整体剥离；
  3. 固定 lockfile，避免构建漂移。
- 替代方案：完全不使用 toolkit，手写少量 UI 辅助函数（工作量大但风险最低）。

## 中风险

### R4 · 划词弹窗的沙箱与参数细节

- 可能性：中｜影响：中
- 事实：`doc` 是阅读器 iframe 的 document，`append` 由父进程 `cloneInto` 包装；`append` 必须**同步**调用，否则 reader 直接抛错；`params` 的具体字段属于实现细节。
- 缓解：先同步注入占位节点，再异步填充；不在弹窗内使用外部资源；对 `params.annotation?.text` 做存在性与长度校验；阶段 5 用真实阅读器逐项验证并记录实际字段。

### R5 · DeepSeek 思考模式默认开启导致成本与延迟

- 可能性：高（默认行为）｜影响：中
- 事实：官方文档确认思考模式默认开启，`reasoning_effort` 默认 `high`，输出 token 计入计费。
- 缓解：默认发送 `thinking: {type:"disabled"}`；设置面板提供开关与 effort 选择并说明成本；把 `thinking` 纳入请求指纹与缓存键。

### R6 · 大论文的内存与 UI 性能

- 可能性：中｜影响：中
- 缓解：分页惰性渲染；页面文本按需从缓存读取；单页片段在 DOM 中做虚拟化或分块插入；文本提取与分段在工作线程/异步任务中执行，不进主线程长任务；缓存单页一文件，避免整篇 JSON 反复序列化。

### R7 · 附件被替换 / 页码错位导致译文张冠李戴

- 可能性：中｜影响：中—高
- 缓解：缓存键包含原文哈希；页面级 `textHash` 校验；附件 `attachmentHash` 变化时整篇标记失效；UI 提示「附件已更新，需重新翻译」。

### R8 · API Key 在 Linux 上无法加密存储

- 可能性：中（仅 Linux 无 Secret Service 时）｜影响：中
- 缓解：`Zotero.OSKeyStore.available` 探测；不可用时按官方做法向用户确认后再明文回退，并在 UI 与文档中**明确写明这不是加密存储**（需求 11.2 禁止把临时方案称为安全加密）。

### R9 · 并发与状态竞争导致重复请求 / 重复计费

- 可能性：中｜影响：中
- 缓解：队列去重键 = 缓存键；任务状态机单一写入点；「任务 ID + 结果提交校验」防止迟到响应写入；对同一页的重复点击返回同一 Promise。单元测试覆盖优先级、取消、迟到响应。

## 低风险

### R10 · 多窗口场景

- 可能性：低｜影响：中
- 缓解：所有窗口相关操作放在 `onMainWindowLoad/Unload`；`shutdown` 遍历 `Zotero.getMainWindows()` 清理；工作区宿主以 attachment 为键避免跨窗口串台。

### R11 · 许可证与代码来源合规

- 可能性：低｜影响：中
- 缓解：只研究 zotero-pdf-translate 等项目的接口用法与流程，不复用其代码；模板默认 AGPL-3.0-or-later，最终许可证在阶段 1 与用户确认。

### R12 · 构建产物遗漏资源

- 可能性：低｜影响：高（但易检测）
- 缓解：阶段 7 强制检查 XPI 内是否含 `manifest.json`、`bootstrap.js`、打包后的 JS、`locale/`、`content/` 资源；同时检查**不应包含**的东西（API Key、`.env`、开发依赖、源码 map）。

---

## 需要在阶段 1 之前就确定的事项（阻塞项检查）

| 事项                      | 状态           | 说明                                                                                      |
| ------------------------- | -------------- | ----------------------------------------------------------------------------------------- |
| 目标 Zotero 版本          | 已确定         | 10.0.6                                                                                    |
| 真实 Zotero 10.0.6 可用性 | **待用户确认** | 阶段 1 需要在真实 Zotero 10.0.6 上安装 `.xpi`；请用户确认本机已有该版本（本机为 Windows） |
| 实测操作系统              | 计划           | Windows x64（当前开发机）；macOS/Linux 若需支持请用户明确                                 |
| DeepSeek API Key          | 阶段 3 才需要  | 阶段 1、2 不需要                                                                          |
| 测试用 PDF                | 阶段 2 需要    | 1 份可搜索 PDF + 1 份扫描版 PDF                                                           |
| 插件命名空间 / 许可证     | 待用户确认     | 见 architecture.md §7.4                                                                   |
