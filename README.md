# DeepSeek Academic Translator

面向学术论文阅读场景的 Zotero 翻译插件（暂定名 **DeepSeek Academic Translator**）。

目标平台：**Zotero 10.0.6**（2026-10-07 发布的当前稳定版，内核 Mozilla 140.17.0esr）。

## 当前状态

**阶段 1、2 已验收。阶段 3（DeepSeek 逐页翻译）已交付。翻译来源扩展已实现（见下）。尚未开始阶段 4。**

### 翻译来源扩展（本次新增）

后端翻译来源从"只有 DeepSeek"扩展为**多个来源统一接口**，业务层完全不知道文本最终发往哪里。

- 统一接口 `TranslationProvider`（`src/adapters/translation-provider.ts`）区分两类后端：
  `llm`（提示词驱动，如 DeepSeek）与 `mt`（传统机器翻译，如 Google/Bing）。
- **免费来源**：Google 翻译、Bing 翻译、DeepL（网页端点）、MyMemory，全部无需 API Key。
  其中 Google 需要请求令牌 `tk`，算法已移植（`src/adapters/mt/google.ts`）。
- **本地部署来源**：LibreTranslate、MTranServer，配置里可改地址，离线零成本。
- **机器翻译基类**（`src/adapters/mt/mt-base.ts`）统一补上用户要求的
  **分块 + 限速 + 失败退避**：长文本按句切分、按服务设置最小请求间隔、只对可恢复错误退避重试。
- **自动模式**（`src/adapters/dispatcher.ts`）：先探测各来源可用性（结果缓存 5 分钟），
  再把同一页的不同段落分派给可用来源，单个来源失败即摘除并切换下一个；全部失败才报 `provider_unavailable`。
- 设置面板新增"翻译来源"下拉（自动 / DeepSeek / Google / Bing / DeepL / MyMemory / MTranServer / LibreTranslate）
  与"测试全部来源"按钮。

免费接口为逆向公开端点（非官方、可能失效），因此默认来源仍是 DeepSeek；在设置中切换到
「自动」或某个免费来源即可零成本翻译。

### 阶段 3 已实现

- DeepSeek Provider（OpenAI 兼容 `POST /chat/completions`），模型可配置，默认 `deepseek-flash`；默认关闭思考模式以省时省费。
- 统一 `TranslationProvider` 接口，业务层不接触厂商返回结构。
- 错误分类（认证/参数/余额/限流/网络/超时/服务端/空返回/截断/取消/未知）+ 指数退避 + 抖动 + 遵循 `Retry-After`；不可恢复错误不重试。
- 逐页翻译：默认并发 3、可取消、逐段状态、页内进度；单段失败不影响其它段落。
- **公式与图片的合理处置**：公式/公式化片段识别后**不送模型**，原样保留并标注；图片数量在译文栏明确提示（原文见左栏），不静默丢弃。
- API Key 经 `Zotero.OSKeyStore`（系统钥匙串/DPAPI）加密存储；平台不支持时如实标注为未加密。

### 阶段 3 实际验证结论

用两篇真实论文直连 DeepSeek API 实测：综述论文第 1 页 9/9 段、生物论文第 1 页 12/12 段、
第 8 页（最密）**73/73 段全部成功、0 失败**；识别出 5 处公式并原样保留；
图片计数逐页正确（第 2 页 24 处、第 5 页 10 处）。

过程中定位到一个只会在真机暴露的缺陷：`Zotero.HTTP.request` 被当作自由函数调用导致
`this._requestInternal is not a function`，**所有请求都失败**——用 mock 测是发现不了的。

详见 [docs/verification/phase-3.md](docs/verification/phase-3.md)。

当前仓库是可构建、可在真实 Zotero 10.0.6 中加载的插件工程（阶段 1 范围），
外加阶段 0 的核验文档。

### 阶段 2 已实现

- PDF 逐页文本提取：`Zotero.PDFWorker.getFullText()` + 分页符还原 + **页数一致性校验**，
  校验失败自动降级为单页模式并告警。
- 扫描版/无文本层 PDF 的显式识别（不让空文本冒充成功）。
- 页眉页脚等重复行的检测（只报告，不擅自删除原文）。
- 页面数据模型：内部 0 基索引 / 物理页码 / 显示标签三者分离，片段列表与原文哈希齐备。
- 双栏工作区：原文 / 译文并列、列标题、上一页/下一页/页码跳转、当前页与总页数、同步滚动开关。
- 工作区宿主抽象：以 `Zotero_Tabs` 打开主窗口标签页，同一 PDF 复用、不同 PDF 隔离。
- 按页惰性渲染，长论文不会因一次性加载全文而卡顿。

### 阶段 2 实际验证结论

用真实论文（24 页、双栏、含公式与参考文献）在 Zotero 10.0.6 中实测：
**24 页全部正确分页**（`totalPages == extractedPages == 24`，无降级、无空白页），
233 ms 完成提取，共 229 个片段；工作区标签页成功挂载并渲染（原文 9 段 / 译文 9 个待译区块）。

详见 [docs/verification/phase-2.md](docs/verification/phase-2.md)。

**阶段 2 未验证项**：生产构建下点击入口的人工路径、同步滚动手感、扫描版 PDF、
带工作区标签页重启的会话恢复。

### 修订：0.2.0 修复了"双栏变上下堆叠"

用户安装后反馈左右布局未生效，定位为**样式表未应用**（插件版本未变导致 Gecko
复用了旧版本的 `chrome://` 缓存样式）。修复方式：

1. 结构性布局改为 **inline 样式**，即使样式表完全加载失败也保证左右两栏；
2. 样式表加载成功/失败都会写入日志，且「运行环境自检」新增 `plugin stylesheet` 一项；
3. 版本号升到 **0.2.0** 以强制刷新缓存。

已用"故意删除 styles.css 的 XPI"验证：样式表加载失败时布局依旧左右并排。
详见 [docs/verification/phase-2.md](docs/verification/phase-2.md) 第 6 节。

### 阶段 1 已实现

- 以 `zotero-plugin-template` v3.1.0 为基线，依赖升级到 `zotero-plugin-toolkit` 6.0.0 / `zotero-types` 4.1.3。
- `manifest.json` 锁定 Zotero 10：`strict_min_version: 10.0`、`strict_max_version: 10.0.*`。
- 完整 bootstrap 生命周期（含主窗口 load/unload 钩子）与幂等清理。
- 条目面板侧边栏入口（官方 `Zotero.ItemPaneManager.registerSection`），仅在存在 PDF 附件时可用，并可运行**运行环境自检**（真实 API 能力检测 + 日志）。
- 最小设置面板（官方 `Zotero.PreferencePanes.register`）：启用开关、恢复默认值、环境自检。
- 统一日志模块（`Zotero.debug`，带模块与级别标识，敏感信息脱敏）。
- 简体中文与英文 FTL 资源。
- 可复现构建：`npm run build` 产出 `.scaffold/build/deepseek-academic-translator.xpi`。

### 阶段 1 实际验证结论

在真实 Zotero 10.0.6（Windows x64）中启动并捕获 Zotero 自身调试输出：
bootstrap 被调用、生命周期与日志正常、侧边栏入口与设置面板注册成功、
**11/11 运行时 API 能力检测通过**（含 `Zotero_Tabs.add` 与 `Zotero.OSKeyStore`）。

详见 [docs/verification/phase-1.md](docs/verification/phase-1.md)。

**未验证项**（未完成，不得视为通过）：通过 Zotero UI 安装 `.xpi`、停用→启用往返；
`npm run test`（scaffold 测试夹具在本机挂起）；macOS / Linux。

## 开发

```powershell
npm install
npm run build          # 生成图标 → 打包 → tsc 类型检查
npm run lint:check     # prettier + eslint
npm start              # 用独立开发 profile 启动 Zotero 并加载插件
```

构建产物：`.scaffold/build/deepseek-academic-translator.xpi`

安装与验证步骤见 [docs/development.md](docs/development.md)。

## 阶段 0 交付物

| 交付物                      | 文件                                                   |
| --------------------------- | ------------------------------------------------------ |
| 版本与兼容性核验报告        | [docs/compatibility.md](docs/compatibility.md)         |
| 关键 API 对照表             | [docs/api-compatibility.md](docs/api-compatibility.md) |
| 技术架构设计 + 依赖版本建议 | [docs/architecture.md](docs/architecture.md)           |
| 分阶段开发计划              | [docs/roadmap.md](docs/roadmap.md)                     |
| 主要风险及替代方案          | [docs/risks.md](docs/risks.md)                         |

## 三条必须先知道的事实修正

1. Zotero 10.0.6 真实存在，可作为目标版本；但**当前公开 Git 镜像只有到 `10.0.5` 的 tag**，因此本轮核验基于 `10.0` 分支 HEAD（内容与 10.0.6 变更日志一致）。详见 [docs/compatibility.md](docs/compatibility.md)。
2. 需求中候选模型 `deepseek4.1-flash` **不是有效模型 ID**。DeepSeek 官方有效 ID 为 `deepseek-flash` 与 `deepseek-v4-pro`。详见 [docs/compatibility.md](docs/compatibility.md)。
3. `Zotero_Tabs.add` 存在，但属于主窗口内部全局对象，**不是官方文档化的公开 API**；`renderTextSelectionPopup` 是官方公开事件类型。详见 [docs/api-compatibility.md](docs/api-compatibility.md)。

## 许可与合规

参考项目（如 zotero-pdf-translate）仅用于研究其接口用法与流程设计，不复用其代码。
本仓库沿用模板的 **AGPL-3.0-or-later**；如需更换许可证，请在阶段 2 前告知。
