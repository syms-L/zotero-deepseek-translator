# 技术架构（1.0）

更新日期：**2026-10-27**

目标运行时：**Zotero 10.0.6**，Firefox 140 内核，Windows x64 为当前主要验证平台。

本文描述当前代码的实际结构；阶段 0 中的候选方案已被实现结果替代。
版面规则的修改历史、策略代价和回归样本见
[layout-algorithms.md](layout-algorithms.md)。

## 1. 总体结构

```text
Zotero 主窗口
├── addon/bootstrap.js
│   └── 加载 content/scripts/deepseek-translator.js
├── 条目面板 ItemPaneManager
│   ├── 打开翻译工作区
│   ├── 测试翻译来源
│   ├── 统计摘要与配置
│   └── 紧凑日志与详情窗口
├── 设置面板 PreferencePanes
│   ├── 常规 / DeepSeek API
│   ├── 翻译来源与端点
│   └── 预翻译 / 缓存 / 日志 / 统计维护
├── 原生 Reader 混合模式（默认）
│   ├── Reader browser（左）
│   │   └── Zotero 原生 PDF 交互与标注
│   └── translation browser（右）
│       └── 当前页译文 Canvas / 编辑层
└── 经典工作区标签页 Zotero_Tabs（回退）
    ├── 原文 Canvas
    └── 译文 Canvas
```

构建入口为 `src/index.ts`，由 esbuild 打包为单个
`addon/content/scripts/deepseek-translator.js`。`addon/` 中其余内容是原样进入
XPI 的静态资源。

## 2. 分层与依赖

| 层       | 主要文件                             | 职责                                         |
| -------- | ------------------------------------ | -------------------------------------------- |
| 生命周期 | `addon/bootstrap.js`、`src/hooks.ts` | 启动、关闭、主窗口与注册清理                 |
| 集成     | `src/integration/*`                  | 条目面板、设置页、工作区标签页               |
| 展示     | `src/ui/*`                           | Canvas、文本层、标注层、对话框和工具栏       |
| 领域     | `src/core/*`                         | 文档模型、分段、翻译编排、队列、提示词和日志 |
| 适配     | `src/adapters/*`                     | pdf.js、HTTP、翻译来源和 Zotero 标注         |
| 存储     | `src/storage/*`                      | 持久缓存、凭据和用量统计                     |
| 工具     | `src/utils/*`                        | DOM、本地化、偏好设置和窗口检查              |

业务层不直接调用具体翻译厂商。所有来源实现 `TranslationProvider`，翻译服务只
调用 `Dispatcher` 的 `translate()` 和 `probe()`。

## 3. 生命周期

`bootstrap.js` 在启动时注册 `chrome://deepseek-translator/` 并加载主 bundle。
`hooks.ts` 等待 Zotero 的初始化、解锁和 UI ready 后：

1. 初始化本地化。
2. 输出运行时能力报告。
3. 注册设置面板和条目面板。
4. 初始化工作区宿主和 Reader 事件监听。
5. 为主窗口注入主窗口 FTL 和插件样式。
6. 在开发构建中运行可选验证脚本。

关闭时先取消翻译并刷新缓存，再关闭工作区、注销入口、移除样式并删除全局插件实例，
从而支持不重启 Zotero 的停用/重新启用。

## 4. 文档与页面模型

`src/core/types.ts` 是跨模块数据结构的唯一来源。

```ts
AttachmentDocument
  attachmentID / libraryID / attachmentKey / attachmentHash
  pages: PageRecord[]
  extraction: ExtractionReport

PageRecord
  pageIndex / width / height
  text / textHash
  blocks -> segments: SegmentRecord[]
  images / imageCount
  status / doneCount / error

SegmentRecord
  segmentID / ordinal / kind
  rect / fontSize / indent / column
  sourceText / sourceHash / targetText
  status / attempts / errorCode
```

页码规则：

- `pageIndex` 始终是 0 基内部索引。
- 物理页码只在显示时由 `pageIndex + 1` 得到。
- `displayLabel` 是用户可见标签；没有标签时回退到物理页码。

区块种类：

- `paragraph`：正常学术正文，送翻译。
- `reference`：参考文献；默认不翻译。
- `formula`：公式或符号文本，原样保留。
- `table`：表格，当前默认原样保留。

参考文献采用文档级状态：识别到 `References`、`Bibliography`、`Works Cited`
或中文“参考文献”等独立标题后，其后所有页面的正文区块都标为 `reference`。
标题本身仍可翻译，以避免为每条文献分别猜测和发送请求。

## 5. PDF 提取与版面分析

PDF 读取以随插件分发的 pdf.js 4.10.x 为底层。

### 5.1 加载方式

pdf.js 不打入启动 bundle，而是在首次需要时通过
`ChromeUtils.importESModule()` 加载：

```text
content/vendor/dsat-pdfjs-env.mjs
content/vendor/dsat-pdfjs-boot.mjs
content/vendor/pdfjs/pdf.min.mjs
content/vendor/pdfjs/pdf.worker.min.mjs
```

加载 pdf.js 的模块拥有自己的模块全局，因此 `navigator`、`document` 等环境对象
必须在对应引导模块中设置，不能只在插件沙箱中设置。

使用 4.x 的原因：5.x 在 Firefox 140 中调用
`Map.prototype.getOrInsertComputed`，当前运行时不存在该 API。

### 5.2 版面

`src/adapters/pdf-blocks.ts` 执行：

1. 读取 `getTextContent()` 的文字项和样式。
2. 按基线和字号聚合成行。
3. 通过行间空档识别空白走廊，并检测双栏沟槽。
4. 用整段区域的支持比例排除偶然沟槽。
5. 按列合并行，形成标题和正文段落。
6. 识别表格、公式、独立符号文本和图片区域。
7. 输出阅读顺序、PDF 坐标、字号、首行缩进和栏号。

字体信息用于区分段内小标题和正文。标题通常使用独立字体资源，且最后一行明显短于
栏宽；参考文献中正体/斜体交替不会触发同样的边界规则。

图片通过 `getOperatorList()` 和变换矩阵定位。译文 Canvas 先复制原页图片区域，再擦除
可翻译文字区域并绘制译文。

## 6. 文本清理与公式保护

PDF 文本层可能包含字体缺字和错误 Unicode 映射。处理顺序是：

1. 先根据原始文本判断整个区块是否为公式/符号文本。
2. 对确定送翻译的正文，移除控制码、私用区字符和不可用的替换字符。
3. 在请求前用 `protectSymbolSpans()` 将行内数学片段替换为 `⟦n⟧`。
4. 翻译完成后先用 `stripLatexMarkup()` 清理模型自造的 LaTeX。
5. 再用 `restoreSymbolSpans()` 恢复原始符号。

提示词 `PROMPT_VERSION = 3`，要求模型：

- 不改写变量、数字、单位、引用和公式编号；
- 原样复制占位符；
- 不自行添加 `\(...\)`、`\[...\]`、`\text{...}` 等标记；
- 输出简体中文时使用简体字形。

## 7. 翻译流水线

```text
translatePage(attachmentID, pageIndex)
  → TranslationQueue.enqueue()
  → createDispatcher()
  → 选择 paragraph（和可选的 reference）
  → buildSystemPrompt() / buildUserPrompt()
  → protectSymbolSpans()
  → provider.translate()
  → stripLatexMarkup() / restoreSymbolSpans()
  → segment done
  → putCached()
  → onSegmentUpdated / onPageUpdated
  → 工作区合并重绘
```

单页内部按 `perf.concurrency` 建立工作池。`auth_failed`、
`insufficient_balance`、`bad_request`、`config_missing` 和
`provider_unavailable` 视为整页不可继续的致命错误；其他可恢复错误允许同页其他段继续。

`src/core/continuation.ts` 在文档阅读顺序中检查相邻正文块。只有底部到顶部、
跨页或跨栏、前句未结束且后块以小写续文开始时，才把相邻原文/已有译文加入当前
请求的上下文。两个区块不会合并，上下文相关的缓存键也会与普通片段区分。

### 7.1 来源调度

`src/adapters/dispatcher.ts` 提供两种实现：

- `SingleProviderDispatcher`：固定来源。
- `AutoDispatcher`：探测来源池，按成功顺序轮转分派片段；不可恢复错误会摘除该来源。

探测结果短时间缓存，避免每次翻译页面都重新探测全部服务。自动顺序由
`provider.auto.order` 和用户在设置页中选择的来源集合决定。

### 7.2 机器翻译分块

`MtProvider` 为传统机器翻译统一实现：

- 按句子边界分块；
- 遵守 `mt.chunkChars`；
- 每个服务有最小请求间隔；
- 可恢复错误使用退避；
- 每个响应经过文本校验，拒绝错误页、源文回显和明显非译文内容。

## 8. 队列、并发与预翻译

`src/core/task-queue.ts` 维护一个全局队列：

| 优先级     | 来源               |
| ---------- | ------------------ |
| `current`  | 当前正在看的页面   |
| `user`     | 用户明确要求的页面 |
| `prefetch` | 相邻页面后台预翻译 |

队列特性：

- 页面任务 ID 为 `<attachmentID>:<pageIndex>`。
- 同一页不会同时运行两个任务。
- `perf.concurrency` 控制全局页面并发。
- 后台预翻译不能占满所有槽位，至少一个槽留给当前页/用户任务。
- 切换页面时取消旧页面的预翻译，但已经完成的片段仍保留在缓存中。

## 9. 持久缓存

缓存位于 Zotero 数据目录下的插件子目录：

```text
deepseek-translator/
  cache-<attachmentKey>.json
```

每个附件一个 JSON 文件。写入时先写 `.tmp`，随后移动到正式文件。写入有短延迟合并，
避免每个片段都触发一次磁盘写。

缓存键包含：

- 缓存格式版本；
- 附件 key 与附件文件哈希；
- 页码和段序号；
- 原文哈希；
- 源语言、目标语言；
- DeepSeek 模型与 base URL；
- 提示词版本和系统提示词哈希；
- 分段器版本。

当前不把实际翻译来源放进缓存键。这样同一文本在不同来源之间可共享缓存，但不同
来源生成不同译文时不会再请求。这个行为属于产品决策，不是透明无影响的优化。

## 10. 工作区 UI

### 10.0 原生 Reader 混合模式

- `ui.readerMode` 默认是 `hybrid`。插件通过 `Zotero.Reader` 打开或复用原生
  PDF Reader，并在其标签容器内追加一个译文 browser 和分隔条。
- 原生 Reader 保持自己的原文页面、选择、搜索、目录、链接、高亮、下划线和笔记
  功能；插件不覆盖其指针交互层。
- 右栏复用经典工作区的“仅译文”投影，只显示当前页，并跟随原生 Reader 的页索引
  和页内纵横滚动比例。用户滚动译文右栏时也会把页码、纵向位置和横向位置回写
  原生 Reader；程序化滚动使用双轴回声保护，避免两栏互相拉扯。
- 混合模式首次打开时不会预读整篇 PDF；点击“翻译本页”或“仅译文”后才提取文本，
  避免插件 pdf.js 的整篇提取长期占用主线程。
- 右栏工具栏的“仅译文”会隐藏原生 Reader 并将译文扩展到全宽，同时启用译文栏
  自身翻页；切回“原文对照”时把当前页同步回原生 Reader。
- 译文不再维护独立主题配置；每次读取原生 PDF view 当前实际使用的
  `theme.background`、`theme.foreground` 和 `invertImages`，主题、自定义配色与
  系统深浅色切换都会同步到译文 Canvas、富文本块和页面底色。
- 译文顶栏使用单行图标工具栏，不再出现横向滚动条；翻译和自动翻译分别使用
  “译”“AUTO”字形图标，自适应使用框内双向箭头，同步缩放使用双向循环箭头与
  加号。所有按钮均提供悬停说明，编辑、仅译文、自动翻译和同步缩放会切换按下强调色。
- 同步缩放在开启后把译文栏的缩放倍率传给原生 PDF view，也会反向应用原生 Reader
  的缩放变化，并在缩放后重新对齐当前页与纵横滚动位置。
- 原生 Reader 工具栏提供鲸鱼图标按钮。容器适配失败时自动打开经典工作区。
- Reader 标签容器中的 `_popupset` 被移出 Flex 布局流，避免拖动分隔线时它占据
  一段宽度并在两栏之间留下黑条；原生 browser 用 `flex-grow` 填满剩余空间。
- 经典双栏仍可通过设置页或 `ui.readerMode = "classic"` 使用。

### 10.1 原文页

- Canvas 绘制真实 PDF 页面。
- 透明 text layer 按 pdf.js 文字项定位，支持选择与复制。
- annotation layer 绘制 Zotero 中保存的高亮、下划线和便签矩形。

### 10.2 译文页

- 使用原文页相同尺寸和比例创建 Canvas。
- 先复制原页图片，再擦除译文区块覆盖的原文字。
- 按原区块坐标、栏宽、字号和首行缩进绘制中文。
- 译文超出矩形时允许纵向扩展，但不改变其他栏的起点。
- Canvas 上覆盖由实际换行结果生成的透明文本层，支持选择和复制译文。
- “仅译文”模式隐藏原文 pane 与同步滚动控件，并按剩余全宽重新计算译文缩放；
  “原文对照”恢复双栏布局。

### 10.3 编辑模式

- 用绝对定位的虚线矩形显示每个区块。
- 未识别为正文的区块可被选中并转为 `paragraph`。
- 已翻译正文可临时隐藏在译文 Canvas 中，从而显示原文背景。
- 隐藏状态只属于当前视图，不写回缓存或页面模型。

### 10.4 同步滚动

滚动同步按两栏内容高度比例计算。程序写入后记录预期值，滚动事件与预期一致时视为
自身回声而忽略，避免两栏互相触发形成抖动。

原文和译文各自维护缩放倍率。Ctrl+滚轮改变鼠标所在面板：同步滚动开启时两侧一起
改变，关闭时只改变当前面板；缩放范围为 0.1–5，虚拟变换按动画帧合并，停止后
再重绘高清 Canvas。自适应按钮将两侧倍率重置为 1。上下键滚动当前面板；左右键在
横向溢出时平移，否则切换上一页/下一页。

## 11. Zotero 标注

`src/adapters/annotations.ts` 通过普通 Zotero annotation item 读写标注：

- 高亮、下划线和便签都是 PDF 附件的子条目。
- 标注文本、评论、颜色、页码和矩形保存在 Zotero 数据模型内。
- 插件无需控制原生阅读器；原生阅读器和翻译工作区读取同一份库数据。
- pdf.js 使用左上角、y 向下的坐标，Zotero 使用左下角、y 向上的 PDF 坐标；
  `flipRectsVertically()` 负责转换。

## 12. 设置、日志和统计

### 设置

设置面板绑定 `addon/prefs.js` 中的默认值。DeepSeek Key 不走普通 preference 输入，
而是由脚本调用 `Zotero.OSKeyStore` 后保存密文。

其他正式 API 的服务凭据目前直接通过密码输入绑定普通 preference。密码框只隐藏
显示，不等于加密存储。

### 用户日志

`src/core/view-log.ts` 保存最多 200 条内存事件。条目面板显示最新若干行和
信息/错误计数，详情窗口显示完整列表并可清空。日志不持久化。

### 统计

用量按来源记录字符数、请求数和失败数，保存在一个 JSON 字符串偏好中。统计设置
可以选择全部或当前附件，以及字符、请求或失败为摘要口径。

## 13. 关键兼容性约束

1. `Zotero_Tabs.add` 是主窗口内部 API，必须隔离在 `tabs-host.ts`。
2. 原生 Reader 的 `_tabContainer`、`_internalReader` 和 PDF event bus 是内部 API，
   只能从 `reader-hybrid.ts` 访问；UI 和领域层不得直接依赖。
3. 自定义 tab type 不能含 `-`，否则 Zotero 会按第一段解析 hook 名。
4. 含工作区 tab 的会话恢复需要最小 `restoreState` hook，当前策略是不恢复该 tab。
5. pdf.js 使用 fake worker 和内置字形路径渲染；不能假定特权沙箱有普通 Worker URL。
6. 主窗口没有可靠的 `ResizeObserver` 使用前提，工作区监听 window resize。
7. 样式表加载失败时，结构性布局使用 inline 样式保留左右双栏。
8. `Zotero.HTTP.request` 必须作为对象方法调用，不能先解构为自由函数。
9. 混合模式限制 Canvas DPR、跳过未翻译页的额外 render，并使用动画帧合并原生
   Reader 的滚动事件；修改这些路径前应重新做长文档交互性能验证。

## 14. 当前架构边界

- 没有 OCR，扫描版 PDF 无法形成文字层。
- 表格内容不翻译。
- 混合模式的 Reader 容器适配锁定 Zotero `10.0.*`，更高版本需重新核验内部结构。
- 付费来源凭据尚未统一进入安全存储。
- 跨平台和复杂 PDF 版面仍需更大回归矩阵。
