<p align="center">
  <img src="addon/content/icons/deepseek-translator-96.png" width="128" height="128" alt="DeepSeek Academic Translator 图标">
</p>

# DeepSeek Academic Translator

一个面向 **Zotero 10** 的 PDF 翻译插件，能够基于 **DeepSeek API** 实现页面尺度保持的 PDF 全文翻译。当前版本 **1.0**。

目标平台：**Zotero 10.0.6**（`strict_min_version: 10.0`，
`strict_max_version: 10.0.*`），开发与真机验证环境为 Windows x64。

> 本文按 2026-10-23 的工作区源码更新。代码现状、验证边界和已知缺口见
> [docs/current-status.md](docs/current-status.md)；`docs/verification/` 下的
> 阶段报告是历史验收记录，不代表 1.0 的所有新增功能都已重新完成真机验收。

## 项目简介

DeepSeek Academic Translator 为 Zotero 中的 PDF 论文提供独立翻译工作区。插件
使用 pdf.js 提取文字、坐标和版面结构，将翻译结果重新排版到与原文尺寸一致的
Canvas 中；原文与译文可以并排滚动、独立缩放，也可以切换为仅译文阅读。

默认使用 DeepSeek API，同时支持免费在线服务、本地部署服务和正式商业 API。
翻译任务、并发控制、失败重试、缓存和跨页续段上下文均在插件内统一管理。

## 主要能力

- **按原版面阅读和翻译 PDF**：使用随插件分发的 pdf.js 4.x 提取文字与坐标，
  识别双栏、段落、标题、表格、公式和图片，在右侧 Canvas 中按原版面绘制译文。
- **可选择、可复制、可标注的原文页**：Canvas 上覆盖透明文本层；选中原文后可直接
  复制，或通过浮动工具栏创建 Zotero 高亮和便签。标注写入 Zotero 库，与原生阅读器
  使用同一份标注数据。
- **逐页翻译工作区**：上一页/下一页、页码跳转、双栏同步滚动、页内进度、取消、
  失败段重试、翻译来源切换和来源可用性探测。新工作区默认开启同步滚动、关闭
  自动翻译；顶栏可切换自动翻译、按 Ctrl+滚轮缩放和恢复自适应页面。翻页使用
  `'<' [页码]/共页数 '>'`，并可切换“仅译文 / 原文对照”。
  键盘上下键平滑滚动当前面板；左右键在无横向溢出时翻页，有横向溢出时平移页面。
- **全局任务调度**：当前页、显式用户任务和后台预翻译三级优先级；所有页面共用
  一个并发上限，重复页面任务会去重。
- **持久缓存与恢复**：按附件保存译文，写入采用临时文件替换；重新打开文档时恢复
  已完成段落，附件内容或提示词/分段版本变化后缓存失效。
- **公式与符号保护**：公式区块不送翻译；行内数学符号在发送前替换为占位符，
  返回后恢复。模型自行添加的 LaTeX 标记会被清理，目标为简体中文时会额外约束
  输出字形。
- **跨页/跨栏续段上下文**：同一段从左栏/上一页延续到另一栏/下一页时，两个版面
  区块保持独立，但翻译请求会携带相邻原文，改善连接处的代词、术语和句法。
- **手动区块纠错**：工作区的“编辑”模式显示识别区块。未识别为正文的区块可以
  手动标记并翻译；已翻译区块可以逐块切换回原文显示，译文仍保留。
- **运行信息**：条目面板提供来源探测、翻译统计、缓存状态和紧凑日志；日志详情
  与统计配置使用主窗口浮层，避免条目面板高度溢出。
- **中英文界面**：设置页、工作区、日志和统计字符串均提供 `zh-CN` / `en-US`。
- **译文可选择复制**：译文 Canvas 上覆盖与最终排版一致的透明文本层，可直接选择
  和复制译文。

## 翻译来源

业务层只依赖统一的 `TranslationProvider` / `Dispatcher` 接口。当前代码包含
18 个来源适配器：

- **大模型**：DeepSeek。
- **免费在线端点**：Google、Bing、Lingva、有道、火山、海词、知网、金山词霸、
  DeepL/DeepLX、MyMemory。
- **本地部署**：MTranServer、LibreTranslate。
- **需密钥的正式 API**：DeepL API、Microsoft Translator、Google Cloud
  Translation、百度翻译、有道智云。

默认来源是 DeepSeek。免费网页端点不是官方稳定接口，可能被限流、改协议或失效；
正式使用时可在设置中选择自动、固定来源或本地服务。

## 工作流

```text
Zotero 条目 / PDF 附件
  → 条目面板“打开翻译工作区”
  → pdf.js 逐页提取文字、版面区块和图片
  → 文档模型与段落哈希
  → 全局翻译队列
  → DeepSeek / 免费服务 / 本地服务 / 正式 API
  → 持久缓存
  → 原文 Canvas + 文本层 / 标注层
  → 译文 Canvas + 可编辑区块层
```

工作区使用 `Zotero_Tabs.add` 在 Zotero 主窗口打开标签页。该接口属于 Zotero
内部 API，相关依赖集中在 `src/integration/tabs-host.ts`。

## 安装

1. 安装 Zotero 10.0.x。
2. 下载 `deepseek-academic-translator.xpi`。
3. 在 Zotero 中打开“工具 → 插件”，点击齿轮按钮并选择“Install Add-on From File”。
4. 选择下载的 XPI 文件并重启 Zotero。
5. 打开 PDF 附件，在右侧条目面板展开“DeepSeek 学术翻译”，填写 DeepSeek API
   Key 后即可打开翻译工作区。

PDF 文本会发送到当前选择的翻译服务。译文缓存保存在本机；使用在线服务时，请根
据论文内容和隐私要求选择可接受的服务。

## 构建

```powershell
npm install
npm run build
```

构建产物：

```text
.scaffold/build/deepseek-academic-translator.xpi
```

常用检查：

```powershell
npx tsc --noEmit
npm run lint:check
node scripts/check-response-validation.mjs
```

开发环境、独立 profile、pdf.js 引导方式和真机日志抓取见
[docs/development.md](docs/development.md)。

## 已知边界

- 未实现阅读器原生划词翻译弹窗。“划词”目前指原文选择、复制和创建标注。
- 扫描版 PDF 没有 OCR；没有文本层时只能明确报错，不能翻译。
- 表格默认保留原文，不翻译单元格；检测到参考文献标题后，后续页面默认不再发送
  文献条目，可在设置中开启参考文献翻译。
- 只有 DeepSeek API Key 通过 `Zotero.OSKeyStore` 加密保存。其他付费来源的密钥
  当前直接绑定到偏好设置，后续应迁移到统一安全存储。
- 免费翻译端点、公式识别、表格识别和复杂 PDF 版面仍可能出现误判；手动编辑
  区块是当前的兜底手段。
- 自动构建、类型检查和验证脚本已具备，但自动化测试仍以启动测试和专项脚本为主，
  尚未形成完整单元测试与 UI 回归套件。
- macOS / Linux 未完成真机验收。

## 文档

| 文档                                                    | 内容                            |
| ------------------------------------------------------- | ------------------------------- |
| [current-status.md](docs/current-status.md)             | 1.0 代码现状、能力和验证边界    |
| [architecture.md](docs/architecture.md)                 | 当前实际架构与关键设计          |
| [layout-algorithms.md](docs/layout-algorithms.md)       | 版面算法决策、代价与回归记录    |
| [roadmap.md](docs/roadmap.md)                           | 已完成阶段和后续工作            |
| [development.md](docs/development.md)                   | 构建、开发、调试与验证          |
| [risks.md](docs/risks.md)                               | 当前风险与缓解措施              |
| [compatibility.md](docs/compatibility.md)               | 阶段 0 的 Zotero 10 兼容性调查  |
| [api-compatibility.md](docs/api-compatibility.md)       | 阶段 0 的关键 API 对照          |
| [verification/phase-3.md](docs/verification/phase-3.md) | DeepSeek 与版面翻译历史验收记录 |

## 许可与合规

参考项目仅用于研究接口用法与流程设计，不复用其实现代码。本仓库使用
**AGPL-3.0-or-later**。
