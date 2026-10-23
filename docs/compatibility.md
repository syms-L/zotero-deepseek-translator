# 阶段 0 · 版本与兼容性核验报告

> **历史文档（2026-10-23 标注）：** 本文记录阶段 0 的调研与假设，其中“尚未验证”
> 的状态不代表 1.0 当前实现。当前代码状态见
> [current-status.md](current-status.md)，实际架构见 [architecture.md](architecture.md)。

- 核验日期：**2026-10-09**（Asia/Shanghai）
- 核验环境：Windows 桌面机，Node v24.19.0 / npm 11.17.0 / pnpm 11.25.0 / git 2.55.0
- 核验方式：官方站点与官方源码仓库的实时抓取 + 官方文档阅读。**没有**依赖记忆或推测的 API 名称。

> 本报告中，「已验证」= 已在本机实际抓取到对应事实（HTTP 响应、源码片段、官方文档原文）；「未验证」= 尚未在任何真实 Zotero 运行时中执行。二者严格区分，不互相冒充。

---

## 0. 结论摘要

1. **Zotero 10.0.6 真实存在且为当前稳定版**，2026-10-07 发布，Mozilla 内核 140.17.0esr。可以作为本项目的目标版本。
2. 插件架构仍是「WebExtension 风格 `manifest.json` + `bootstrap.js`」，Zotero 7 确立，Zotero 8/9/10 未变。官方文档建议把 `strict_max_version` 设为 `10.0.*`。
3. 需求点名的接口里，**三个官方公开 API 全部存在于 10.0.6**：`Zotero.ItemPaneManager.registerSection`、`Zotero.PreferencePanes.register`、`Zotero.Reader.registerEventListener('renderTextSelectionPopup', …)`。
4. `Zotero_Tabs.add` 存在，但它是**主窗口内部全局对象**（定义在 `chrome/content/zotero/tabs.js`），不在官方插件开发文档中，属于内部接口，稳定性风险高于前三个。
5. **不存在官方公开的「按页返回文本」接口。** 官方可用的整篇提取是 `Zotero.PDFWorker.getFullText(itemID)` → `{text, extractedPages, totalPages}`，其中页与页之间由 `\f` 分隔（worker 实现细节）。逐页原文的稳定方案需要在阶段 2 用真实 PDF 验证。
6. DeepSeek 官方事实：base_url = `https://api.deepseek.com`，有效模型 ID = `deepseek-flash`、`deepseek-v4-pro`。**`deepseek4.1-flash` 无效**（用户候选名不成立）。
7. Zotero 10 **新增** `Zotero.OSKeyStore`（系统钥匙串/DPAPI/libsecret 支撑的真实加密），这是 API Key 存储的首选方案；但 **Zotero 8/9 没有该模块**。

---

## 1. 目标版本核验

### 1.1 需求问题逐条回答

| 需求提出的问题                     | 核验结果                                                                                                                                                              | 证据                                                                                                                                                                                                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Zotero 10.0.6 是否存在正式发布版？ | **存在**，release 通道当前最新                                                                                                                                        | `https://www.zotero.org/download/` 页面内 `standaloneVersions` 的 `win-x64` = `10.0.6`                                                                                                                                                                             |
| 对应的安装包是否可下载？           | 可下载，HTTP 200                                                                                                                                                      | `https://www.zotero.org/download/client/dl?channel=release&platform=win-x64` → 302 → `https://download.zotero.org/client/release/10.0.6/Zotero-10.0.6_x64_setup.exe`；HEAD 返回 `200`，`Content-Length: 109520032`，`Last-Modified: Wed, 07 Oct 2026 16:43:06 GMT` |
| 正式发布日期                       | **2026-10-07**                                                                                                                                                        | 官方版本历史页：「Changes in 10.0.6 (October 7, 2026)」                                                                                                                                                                                                            |
| 插件架构                           | WebExtension 风格 `manifest.json` + `bootstrap.js`（自 Zotero 7 起）                                                                                                  | 官方《Zotero 7 for Developers》「install.rdf → manifest.json」「XUL Overlays → bootstrap.js」                                                                                                                                                                      |
| 最低兼容版本怎么填                 | 只支持 10 时用 `"strict_min_version": "10.0"`；同理 `"strict_max_version": "10.0.*"`                                                                                  | 官方《Zotero 10 for Developers》「update `strict_max_version` in your manifest.json to `10.0.*`」                                                                                                                                                                  |
| Bootstrap 生命周期与启动/停用机制  | `install() / startup() / shutdown() / uninstall()`；另有仅 Zotero 7+ 的 `onMainWindowLoad() / onMainWindowUnload()`                                                   | 官方《Zotero 7 for Developers》「Plugin Lifecycle Hooks」「Window Hooks」                                                                                                                                                                                          |
| 官方插件注册方式                   | 官方明确要求使用公开 API：`ItemPaneManager` / `ItemTreeManager` / `PreferencePanes` / `Reader.registerEventListener` / Zotero 8+ 的 `MenuManager`，而不是手工注入 DOM | 同上文档各节，均为「Plugins should use this official API rather than manually injecting」                                                                                                                                                                          |
| 模板与 toolkit 的兼容版本          | 模板 `windingwind/zotero-plugin-template` v3.1.0（main）；toolkit 6.0.0；scaffold 0.9.2                                                                               | npm registry + GitHub codeload 实际拉取                                                                                                                                                                                                                            |
| TS 类型声明是否覆盖目标版本接口    | 覆盖需要的接口，但 `Zotero.PDFWorker` 在 `zotero-types` 中被声明为 `any`                                                                                              | `zotero-types@4.1.3` 的 `types/zotero.d.ts:314`：`let PDFWorker: any;`                                                                                                                                                                                             |

### 1.2 Zotero 10.x 版本时间线（官方版本历史页）

| 版本       | 日期           | 与本项目相关的条目                                                |
| ---------- | -------------- | ----------------------------------------------------------------- |
| 10.0       | 2026-08-17     | Zotero 10 首个版本；新增 Reading Mode、高级搜索重写               |
| 10.0.1     | 2026-08-24     | 修数据库访问、启动崩溃                                            |
| 10.0.2     | 2026-09-09     | 安全更新至 140.15.0esr；修复导出的 PDF 缺元素                     |
| 10.0.3     | 2026-09-17     | 拖拽附件、非 HTTP URL、WebDAV 认证                                |
| 10.0.4     | 2026-09-22     | 仅 macOS                                                          |
| 10.0.5     | 2026-09-30     | 大库错误修复                                                      |
| **10.0.6** | **2026-10-07** | 安全更新至 **140.17.0esr**；JPEG2000 PDF 渲染；Local API `+` 解码 |

### 1.3 平台内核

- Zotero 9 与 Zotero 10 共用 **Firefox 140 ESR** 内核（官方《Zotero 10 for Developers》原文：「Zotero 10 uses the same Firefox 140 ESR base as Zotero 9, so there are no changes to the Mozilla platform itself」）。
- Zotero 8 完成了 Firefox 115 → 140 的升级，并把 JSM 全面转为 ESM、移除 Bluebird。
- 结果：**本项目可以安全使用 Zotero 8+ 引入的现代表述（ESM、原生 Promise、`IOUtils`/`PathUtils`）**，无需任何 Zotero 6/7 兼容包袱。

### 1.4 Zotero 10 对插件有影响的具体变更（官方文档原文摘要）

| 变更                                                                            | 对插件的影响                     | 本项目是否受影响                                                   |
| ------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------ |
| 集合树支持多选；`getSelectedCollection()` 等单数 getter 现在会抛错              | 插件若调用单数 getter 会直接报错 | 低（仅在需要时读选中条目，会改用 `getSelectedItems()` / 复数版本） |
| `ItemTree#collectionTreeRow` 移除，改用 `itemsView.viewMode`                    | 若做条目列表定制会受影响         | 无（本项目不做列表定制）                                           |
| `Zotero.MenuManager` 现在会在插件关闭时正确移除菜单 DOM                         | 有利于清理                       | 无                                                                 |
| Cookie 沙箱：`Zotero.CookieSandbox` 移除，改用 `Zotero.HTTP.newCookieContext()` | 若做隔离 Cookie 请求需改         | 低（默认 `anon` 语义即可，不依赖 Cookie）                          |
| 插件 FTL 注册重写：所有插件字符串合并为单一 localization source，带逐语言回退   | 只提供非英文语言包也能正确回退   | **高**（直接决定我们的 i18n 方案）                                 |
| `prefs.js` 默认值改为禁用脚本缓存加载                                           | 插件更新后默认值立即生效         | 中（有利于设置面板）                                               |
| `Zotero.DB.loadExtension()` / `onIdle()` / `addCorruptionHandler()`             | 插件自带 SQLite 扩展能力         | 低（第一版用文件缓存，不用数据库）                                 |
| 本地 HTTP API 安全加固；`Host` 头必须为 localhost/127.0.0.1/[::1]               | 外部工具调用受影响               | 无                                                                 |

### 1.5 源码获取方式与「tag 缺失」说明（重要）

- 官方镜像 `https://github.com/zotero/zotero.git` 在核验时**只有到 `10.0.5` 的 tag**，没有 `10.0.6` 的 tag。
- 但存在 `10.0` 分支，其 HEAD = `536244c2771f590abab9c09a3c27e615e0b318ff`（Tue Oct 6 2026），提交标题为 “Local API: Decode + as a space in form-encoded requests”，**与 10.0.6 变更日志中的最后一条完全对应**。
- 因此本报告的源码级结论基于 **`10.0` 分支 HEAD**，并已确认该 HEAD 内容等价于 10.0.6。若后续出现 `10.0.6` tag，应以 tag 复核一次。

使用的抓取命令（可复现）：

```powershell
git clone --depth 1 --branch 10.0 --filter=blob:none --sparse https://github.com/zotero/zotero.git
git -C zotero-src sparse-checkout set chrome/content/zotero resource
```

---

## 2. 工具链 / 模板 / 类型 兼容性核验

| 组件                   | 版本（核验到的最新）            | 来源                      | 兼容判断                                                                                                                                      |
| ---------------------- | ------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| zotero-plugin-template | **v3.1.0**（main 分支 HEAD）    | GitHub codeload 实际拉取  | 结构、构建链可直接用；但 `addon/manifest.json` 仍写 `strict_max_version: "8.*"`，**必须改为 `10.0.*`**                                        |
| zotero-plugin-scaffold | **0.9.2**（2026-09-08 发布）    | npm registry              | 提供 `build / serve / test / release`；esbuild 打包 `src/index.ts` → `addon/content/scripts/<addonRef>.js`；XPI 名 = `kebabCase(config.name)` |
| zotero-plugin-toolkit  | **6.0.0**（2026-10-03 发布）    | npm registry + GitHub     | README 声明「Zotero 8 is now supported（>=5.1.0）」。**未声明已针对 10 验证** → 阶段 1 实测                                                   |
| zotero-types           | **4.1.3**（2026-07-24 发布）    | npm registry              | 含 `xpcom/pluginAPI/{itemPaneManager,itemTreeManager,menuManager}.d.ts`、`xpcom/reader.d.ts`、`mainWindow/tabs.d.ts`；`PDFWorker` 为 `any`    |
| TypeScript             | 5.9.3（模板锁定 `^5.9.3`）      | 模板 package.json         | 可用                                                                                                                                          |
| esbuild target         | 模板写死 `target: "firefox115"` | `zotero-plugin.config.ts` | 对 Firefox 140 运行时向下兼容，可用                                                                                                           |

### 2.1 关键差异：模板当前并非「为 Zotero 10 而生」

模板 main 分支的 `package.json` 依赖：`zotero-plugin-toolkit: ^5.1.0-beta.13`、`zotero-types: ^4.1.0-beta.4`，`addon/manifest.json` 的 `strict_max_version` 为 `8.*`。

**结论：可以以该模板为基线，但不能假设它已被官方验证兼容 Zotero 10。** 阶段 1 的第一件事就是把依赖升级到 `toolkit 6.0.0` / `zotero-types 4.1.3`、`strict_max_version` 改为 `10.0.*`，然后在真实 Zotero 10.0.6 中安装并验证启动/停用。这是阶段 1 的验收项之一，不是可省略的步骤。

---

## 3. DeepSeek API 核验

来源：`https://api-docs.deepseek.com/`、`/quick_start/pricing`、`/api/list-models`、`/quick_start/error_codes`（全部为本机实时抓取）。

| 项目                    | 核验结果                                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI 兼容 base_url    | `https://api.deepseek.com`                                                                                                       |
| Anthropic 兼容 base_url | `https://api.deepseek.com/anthropic`（本项目不用）                                                                               |
| 有效模型 ID             | `deepseek-flash`、`deepseek-v4-pro`                                                                                              |
| 模型显示名 / 版本       | `deepseek-flash` → DeepSeek-V4.1-Flash；`deepseek-v4-pro` → DeepSeek-V4-Pro-0813                                                 |
| 上下文长度              | 1M tokens（`context_window: 1048576`）                                                                                           |
| 最大输出                | 384K tokens（`max_output_tokens: 393216`）                                                                                       |
| 已退役别名              | `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`（仍被接受，但由 V4.1-Flash 承接）                                            |
| 思考模式                | **默认开启**；`reasoning_effort` 取值 `low` / `high` / `max`，默认 `high`；`thinking: {"type":"enabled"\|"disabled"}` 可显式开关 |
| 聊天端点                | `POST /chat/completions`；另有 `/responses`、FIM、files、`GET /models`、`GET /user/balance`                                      |
| 计费                    | 峰谷价差异（谷时=峰值一半）；缓存命中价远低于未命中                                                                              |

### 3.1 需求中的候选模型名必须修正

- 需求写「`deepseek4.1-flash` 仅作为待验证的候选名称」——**核验结论：该 ID 不存在**，官方模型列表中没有它。它显然是把显示名「DeepSeek-V4.1-Flash」误当成了模型 ID。
- 模型选择器的正确内置项应为：`deepseek-flash`、`deepseek-v4-pro`，并保留「自定义模型 ID」输入框。模型 ID 一律走配置，不在业务代码中硬编码。

### 3.2 错误码（用于第 7.4 节的错误分类映射）

官方错误码：`400` 请求体格式错误、`401` 认证失败、`402` 余额不足、`422` 参数无效、`429` 触发限流、`500` 服务端错误、`503` 服务过载。这与需求要求的错误分类可直接一一对应。

---

## 4. 已实际验证 vs 尚未验证

### 4.1 已验证（证据为源码或官方文档原文）

- Zotero 10.0.6 的存在、日期、内核版本、安装包可达性。
- 插件清单格式、bootstrap 生命周期钩子集合、窗口钩子的存在与语义。
- `Zotero.ItemPaneManager.registerSection` / `unregisterSection` 的完整参数表、必需的四个字段、shutdown 自动清理机制（读自 `xpcom/pluginAPI/itemPaneManager.js` 与 `pluginAPIBase.mjs`）。
- `Zotero.PreferencePanes.register` / `unregister` 的完整参数表、XHTML 片段规则、搜索关键词机制、脚本独立作用域（读自 `xpcom/preferencePanes.js`）。
- `Zotero.Reader.registerEventListener` 的 8 种事件类型与 `{reader, doc, params, append}` 事件结构；`renderTextSelectionPopup` 的真实触发链路（reader 子模块 `src/common/components/common/custom-sections.js` 派发 `customEvent` → 父进程 `reader.js` 附加 `reader` 并转发 `Zotero.Reader._dispatchEvent`）；`params.annotation.text` 为选中文本。
- `Zotero.PDFWorker.getFullText` 的签名与返回值结构；worker 内部以 `\f` 分隔页（读自 `document-worker` 的 `src/pdf/index.js`）。
- `Zotero_Tabs.add` 的签名、返回值 `{id, container}`、tab 类型与 hook 机制（读自 `chrome/content/zotero/tabs.js`）。
- `Zotero.HTTP.request` 的完整 options（含 `timeout` 默认 30000、`cancellerReceiver`、内置 429/5xx 重试与 `Retry-After` 支持）。
- `Zotero.DataDirectory.getSubdirectory(name, createIfMissing)` 的存在。
- `Zotero.OSKeyStore` 的 `available / encrypt / decrypt / isEncrypted / confirmUnencryptedFallback`；且仅 Zotero 10 有（8.0、9.0 分支 404，10.0 与 main 为 200）。
- 模板、scaffold、toolkit、zotero-types 的真实版本号与目录结构。
- DeepSeek 的 base_url、模型 ID、参数、错误码、计费与思考模式。

### 4.2 尚未验证（必须在后续阶段用真实 Zotero 10.0.6 验证，不得提前宣称通过）

1. 插件能否在 Zotero 10.0.6 中安装、启用、停用、卸载（阶段 1 验收）。
2. toolkit 6.0.0 / zotero-types 4.1.3 在 Zotero 10 中的实际行为（阶段 1）。
3. 侧边栏 section 在上述真实版本中的渲染、图标尺寸表现、深色模式表现（阶段 1）。
4. PDF 逐页文本还原是否可靠——`\f` 分隔在真实论文（多栏、公式、页眉页脚、空页、扫描页）上的表现（阶段 2）。
5. 自定义 `Zotero_Tabs` 标签页容器内能否稳定挂载我们的 DOM/XUL，以及切换条目、关闭标签、重启后的行为（阶段 2）。
6. `reader._iframeWindow` / `_internalReader` 的实际可访问性与跨沙箱克隆限制（阶段 2、5）。
7. DeepSeek 真实调用（需要用户提供 API Key，阶段 3）。
8. `Zotero.OSKeyStore` 是否可被插件代码直接调用、在 Windows 上的实际行为（阶段 6）。
9. 真实 Zotero 环境下的自动化测试运行方式（scaffold `test` 对 Zotero 10 的支持）（阶段 7）。

---

## 5. 需求原文中需要修正的假设

| 需求原文                                        | 事实                                                                                                                    | 处理方式                                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 「候选名称 `deepseek4.1-flash`」                | 不存在该模型 ID                                                                                                         | 不予采用，改为 `deepseek-flash` / `deepseek-v4-pro` + 自定义 ID              |
| 「优先使用与 Zotero 运行环境兼容的 OpenAI SDK」 | OpenAI 官方 Node SDK 依赖 Node 专用模块，Zotero 是浏览器沙箱环境；`Zotero.HTTP.request` 与 `fetch` 均可直接调用兼容接口 | 阶段 3 以自研 HTTP provider 为主（详见 architecture.md 决策 D2），并记录原因 |
| 建议目录把 TypeScript 放在 `addon/`             | 真实模板把 TS 源码放在 `src/`，由 esbuild 打包进 `addon/content/scripts/`；`addon/` 是静态资源目录                      | 采用模板真实结构，不机械照搬建议目录（详见 architecture.md）                 |
| 「页面切换不会清空已经完成的译文」等 UI 假设    | 需要先确认工作区挂载点，主窗口标签页与 PDF 阅读器标签页是不同上下文                                                     | 阶段 2 实测后定稿（详见 architecture.md 决策 D1）                            |
| 要求「完整文本」逐页提取                        | 官方无按页 API                                                                                                          | 采用 `getFullText` + `\f` 还原，并准备 reader 内部 API 作为兜底方案          |

---

## 6. 本轮核验使用的资料清单

- Zotero 官方文档：`zotero_7_for_developers`、`zotero_8_for_developers`、`zotero_9_for_developers`、`zotero_10_for_developers`、`changelog`（版本历史）
- Zotero 官方博客：Zotero 10 发布说明
- Zotero 源码（`10.0` 分支）：`chrome/content/zotero/{tabs.js, xpcom/*, xpcom/pluginAPI/*}`
- Zotero 官方子模块源码：`zotero/reader`（reader 内部实现与 selection popup 派发）、`zotero/document-worker`（PDF 文本提取实现）
- 插件生态：`windingwind/zotero-plugin-template`（v3.1.0）、`zotero-plugin-toolkit`（6.0.0）、`zotero-plugin-scaffold`（0.9.2）、`zotero-types`（4.1.3）
- DeepSeek 官方 API 文档（快速开始、模型与定价、模型列表、错误码）
