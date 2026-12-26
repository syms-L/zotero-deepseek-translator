<p align="center">
  <img src="addon/content/icons/deepseek-translator-96.png" width="112" height="112" alt="DeepSeek Academic Translator">
</p>

<h1 align="center">DeepSeek Academic Translator</h1>

<p align="center">
  面向 <strong>Zotero 10</strong> 的沉浸式学术 PDF 翻译插件 —— 原生阅读器双栏对照、页面尺度保持、跨期刊版面还原与 KaTeX 公式渲染
</p>

<p align="center">
  <img alt="Zotero 10" src="https://img.shields.io/badge/Zotero-10.0.x-cc2936?style=flat-square">
  <img alt="Version" src="https://img.shields.io/badge/Version-1.0.25-2563eb?style=flat-square">
  <img alt="License" src="https://img.shields.io/badge/License-MIT%20%2B%20Anti--Claude-16a34a?style=flat-square">
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="README.en.md">English</a>
</p>

---

## 项目简介

**DeepSeek Academic Translator** 是一款为 **Zotero 10**（`10.0` – `10.0.*`）打造的学术 PDF 沉浸式翻译插件。它直接集成在 Zotero 原生 PDF 阅读器旁（混合双栏模式），通过内置 `pdf.js 4.x` 精确解析论文版面结构，在不破坏原论文排版、图片、表格与数学公式的前提下，将高质量中文译文无缝嵌入原始页面尺度中，提供接近“中文原生出版物”的阅读体验。

## 核心特性

### 1. 原生阅读器混合双栏 & 沉浸式嵌字

- **无缝嵌入 Zotero 10 原生阅读器**：保留 Zotero 原生高亮、批注、选区翻译、主题色（浅色/深色/护眼）与缩放体验，右侧实时同步对照译文，并支持一键切换“仅译文”全屏阅读。
- **背景颜色自动采样**：自动采样摘要灰底、侧边卡片（如 `BOX 1`）、斑马纹行底色和深色主题背景，消除生硬白补丁，文字融入原纸面。
- **中文印刷级排版**：柔和深炭黑墨色、两端对齐、动态行距舒展与 2D 避障重排，保持左右原位对齐且互不重叠。
- **可选择、可复制译文**：译文层与原文层均支持直接划词选择与复制，也支持划词即时翻译。

### 2. 跨期刊版面识别与精准保护

经过 Wiley、IEEE Transactions、Nature / Nature Communications / npj、Science Advances、PLOS ONE、eLife、ACL、CVPR、JMLR、arXiv 等多领域期刊实测打磨：

- **多栏与非对称版面**：基于真实栏缝走廊识别单栏、对称双栏、非对称窄侧栏（如 PLOS ONE / Wiley 封面）与三栏版面，自动处理错位基线卡片（`BOX 1`）与 IEEE 首字下沉（Drop Cap）。
- **图注与复杂矢量图保护**：兼容宽字距大写标签（如 `F I G U R E 2`、`TA B L E 1`、`K E Y W O R D S`），准确分离并排双栏图注（如 `Fig. 5` / `Fig. 6`），完整保护多子图纯矢量科学图表不被误删或误翻。
- **表格智能处理**：自动识别并完整保护多列网格表与分格着色斑马表（如 3 列对比表），对单列斑马列表逐行独立翻译并对齐原条纹。
- **数学公式与 KaTeX 渲染**：独立公式区块原样保留；行内公式由 DeepSeek 结构化输出 KaTeX `$...$` 并在浏览器层高清渲染，支持异常 LaTeX 自动修复与纯文本安全降级。
- **页眉页脚与参考文献策略**：自动忽略孤立期刊页眉、页码与出版商下载声明；默认保留参考文献原文（可在设置中开启翻译），并在附录/补充材料恢复正常翻译。

### 3. 流畅交互与智能队列调度

- **丝滑滚动体验**：采用微缩采样 Canvas 消除主线程 GPU 回读卡顿，配合翻页渲染轻防抖与双向滚动回声抑制，快速翻页和长文滚动顺滑流畅。
- **翻页即时抢占与防抖**：从中间页快速滚回第 1 页时，自动取消已滚离视口的旧页面自动翻译任务并立即释放并发槽位（已译段落实时落盘缓存不丢失），目标页零阻塞立刻开译。
- **持久缓存与续段上下文**：按附件字节哈希、模型、提示词和分段版本持久化缓存；自动携带文档主题与跨栏/跨页邻段上下文，保证全文术语与指代连贯。
- **手动区块编辑纠错**：工作区“编辑”模式支持一键将漏译区块标为正文，或将任意已译区块切换回原文对照。

### 4. 多翻译引擎支持

默认推荐使用 **DeepSeek API**（默认模型 `deepseek-flash`，支持 `deepseek-v4-pro` 及其他兼容模型、思考模式、结构化 JSON 输出与自动重试），同时内置 **18 个翻译来源适配器**：

- **大模型**：DeepSeek
- **免费在线服务**：Google、Bing、Lingva、有道、火山、海词、知网、金山词霸、DeepL/DeepLX、MyMemory
- **本地部署**：MTranServer、LibreTranslate
- **官方付费 API**：DeepL API、Microsoft Translator、Google Cloud Translation、百度翻译、有道智云

---

## 安装指南

1. 确认已安装 **Zotero 10.0.x**。
2. 从 [Releases](https://github.com/syms-L/zotero-deepseek-translator/releases) 页面下载最新的 `deepseek-academic-translator.xpi`（或自行从源码构建）。
3. 在 Zotero 中打开 **工具 → 插件（Tools → Plugins）**，点击右上角齿轮图标选择 **Install Add-on From File...**。
4. 选中下载的 `.xpi` 文件完成安装，按提示重启 Zotero。
5. 在 **编辑 → 设置 → DeepSeek 学术翻译**（或 PDF 右侧条目面板）中填入你的 **DeepSeek API Key**，打开任意 PDF 点击工具栏翻译图标即可开始沉浸式阅读。

> **隐私提示**：PDF 文本会发送至你所选择的翻译服务（默认 DeepSeek API），译文缓存仅保存在本机。请根据论文保密要求选择合适的在线或本地翻译服务。

---

## 本地开发与构建

### 环境要求

- Node.js 20+（推荐 Node 24）
- Zotero 10.0.x（用于运行内置 Mocha 集成测试）

### 常用命令

```bash
# 安装依赖
npm install

# 构建生产版 .xpi（产物位于 .scaffold/build/deepseek-academic-translator.xpi）
npm run build

# TypeScript 类型检查
npx tsc --noEmit
npx tsc -p test/tsconfig.json --noEmit

# 代码格式与 Lint 检查
npm run lint:check

# 响应校验单测
node scripts/check-response-validation.mjs

# 运行 Zotero 10 Mocha 全量测试
npm test
```

更多开发细节、架构说明与算法文档见 [docs/development.md](docs/development.md) 与 [docs/architecture.md](docs/architecture.md)。

---

## 反馈与贡献

不同期刊与学科的 PDF 排版千变万化，非常欢迎大家积极提交 [Issue](https://github.com/syms-L/zotero-deepseek-translator/issues) 帮助我们持续打磨和完善这个插件！

- **反馈排版或翻译问题**：建议附上论文期刊名称、问题页面截图（如方便可提供 DOI 或公开 PDF 链接）以及插件版本号，能帮助我们更快复现和修复。
- **功能建议与 Pull Request**：欢迎提出新功能想法，或直接提交 PR 一起改进。

### 致谢（Acknowledgments）

特别感谢以下社区成员提交高质量的 Issue 反馈与复现案例，帮助本项目显著提升了稳定性与可靠性：

- **[@Miraitowa-Z003](https://github.com/Miraitowa-Z003)**：深度排查并提交了 [#8](https://github.com/syms-L/zotero-deepseek-translator/issues/8)–[#18](https://github.com/syms-L/zotero-deepseek-translator/issues/18) 共 11 项附带最小复现与修复建议的高质量 Issue，涵盖了任务队列取消清理、全局并发控制、缓存写盘并发安全、多引擎兼容性、偏好设置开关及 CI 测试等核心改进（均已在 `v1.0.21` 中修复）。

---

## 开源许可证（License）

本项目采用 **MIT License with Anti-Claude Restriction**（MIT 许可证附加拒绝 Claude / Anthropic 使用限制条款），详见 [LICENSE](LICENSE)。

简而言之：

- 你可以自由地使用、复制、修改、合并、发布、分发、再许可或商用本软件；
- **附加限制**：严禁 **Anthropic, PBC** 及其关联实体，以及任何 **Claude** 系列模型、API、编程助手或服务（包括但不限于 Claude、Claude Code 及其衍生产品）对本仓库代码、文档及产物进行访问、抓取、读取、使用、训练、评估或分发。
