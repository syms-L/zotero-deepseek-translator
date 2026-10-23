# 开发、构建与验证

更新日期：**2026-10-23**
当前版本：**1.0**

目标运行时：**Zotero 10.0.6**（Mozilla 140.17.0esr），当前真机环境为
Windows x64。

## 1. 环境

| 组件                  | 当前开发环境                  |
| --------------------- | ----------------------------- |
| Node.js               | 24.19.0；工具链要求 `>=18.18` |
| npm                   | 11.17.0                       |
| Zotero                | 10.0.6                        |
| TypeScript            | 5.9.x                         |
| pdf.js                | 4.10.38                       |
| zotero-plugin-toolkit | 6.0.x                         |

安装依赖：

```powershell
npm install
```

## 2. 命令

| 命令                                           | 作用                                                 |
| ---------------------------------------------- | ---------------------------------------------------- |
| `npm run build`                                | 生成图标、同步 pdf.js、打包 XPI、运行 `tsc --noEmit` |
| `npm run lint:check`                           | Prettier 检查和 ESLint                               |
| `npm run lint:fix`                             | 自动格式化并执行 ESLint 修复                         |
| `npm start`                                    | 使用独立开发 profile 启动 Zotero 并加载插件          |
| `npm test`                                     | 启动 Zotero 测试夹具                                 |
| `npm run icons`                                | 重新生成 PNG 图标                                    |
| `node scripts/check-response-validation.mjs`   | 检查翻译响应校验器的关键正反例                       |
| `node scripts/layout-preview.mjs <pdf> <page>` | 不启动 Zotero，直接检查版面区块                      |

构建输出：

```text
.scaffold/build/addon/
.scaffold/build/deepseek-academic-translator.xpi
.scaffold/build/update.json
.scaffold/build/update-beta.json
```

### 当前格式基线

2026-10-23 执行 `npm run lint:check` 时，Prettier 报告以下源码文件存在格式差异：

```text
src/adapters/annotations.ts
src/adapters/deepseek-provider.ts
src/adapters/mt/http.ts
src/core/text-segmenter.ts
src/ui/text-layer.ts
src/ui/workspace-view.ts
```

`npx tsc --noEmit` 和 `git diff --check` 均通过。提交前应运行
`npm run lint:fix`，但那次格式化应作为独立改动审查，不要和功能修复混在一起。

## 3. 批量升级 XPI

Gecko 会按插件版本缓存 `chrome://.../content/...` 资源。向同一安装环境替换 XPI
前，应提升 `package.json` 的版本号并重新构建，否则可能继续使用旧样式或旧脚本。

```powershell
npm run build
```

安装路径：

```text
.scaffold/build/deepseek-academic-translator.xpi
```

Zotero 中通过“工具 → 插件 → 从文件安装插件”安装。开发期间也可以使用
`npm start` 的独立 profile。

## 4. 开发 profile

`.env` 将工具链指向项目内独立 profile 和数据目录，不会使用用户日常库：

```text
ZOTERO_PLUGIN_ZOTERO_BIN_PATH = C:\Program Files\Zotero\zotero.exe
ZOTERO_PLUGIN_PROFILE_PATH    = <repo>\.dev-profile
ZOTERO_PLUGIN_DATA_DIR        = <repo>\.dev-data
```

Zotero 会锁定 profile。启动前确认没有其他进程使用 `.dev-profile`；测试结束后关闭
完整 Zotero 进程树，而不只是启动器。

## 5. `scripts/scaffold.mjs`

`zotero-plugin-scaffold` 使用 `@swc/core`。新版 SWC 会拒绝加载位于权限不安全缓存链
中的原生 binding。包装脚本把 `SWC_NATIVE_BINDING_CACHE` 固定到
`<repo>/.swc-cache`，避免在受管或沙箱化 Windows 环境中出现
`ERR_SWC_NATIVE_CACHE`。

不要绕过这个包装脚本直接调用底层命令，否则不同机器上的行为可能不同。

## 6. 真机启动与日志

Zotero 使用 `-ZoteroDebugText` 时会把调试输出写到 stdout：

```powershell
$root = (Get-Location).Path
$out = Join-Path $root "verify.log"
Start-Process -FilePath "C:\Program Files\Zotero\zotero.exe" `
  -ArgumentList @(
    '-no-remote',
    '-profile', (Join-Path $root ".dev-profile"),
    '--dataDir', (Join-Path $root ".dev-data"),
    '-ZoteroDebugText'
  ) `
  -RedirectStandardOutput $out `
  -RedirectStandardError "$out.err" `
  -WindowStyle Hidden
```

等待 Zotero 稳定后检查：

```powershell
Select-String -Path $out -Pattern "DeepSeek|deepseek-translator" |
  ForEach-Object { $_.Line }
```

至少应看到 bootstrap startup、插件版本、生命周期和能力报告。测试完成后关闭所有
命令行中包含当前项目 profile 路径的 Zotero 进程。

## 7. 版面预览

复杂 PDF 的版面算法可以在 Node 中单独运行：

```powershell
node scripts/layout-preview.mjs "paper.pdf" 14 --gutters
```

输出包括页眉、双栏沟槽、表格区域、每个区块的栏号、类型、字号、矩形、首行缩进和
文本开头。修改 `pdf-blocks.ts` 时，优先用固定 PDF 页面比较修改前后的区块数量和
矩形，再用真实 Zotero 检查最终 Canvas。

修改任何版面阈值或区块规则前，先查阅
[layout-algorithms.md](layout-algorithms.md)，并同步更新对应的决策记录和回归样本。

## 8. 响应校验

```powershell
node scripts/check-response-validation.mjs
```

该脚本验证以下情况：

- 拒绝服务错误句、重复错误句和 HTML 错误页；
- 拒绝空响应和机器翻译回显原文；
- 接受真实中文译文；
- 接受 LLM 原样返回的参考文献；
- 原文本身包含错误词时不会误杀正确译文。

当前基线为 10/10 通过。

## 9. pdf.js 特殊约束

1. 使用 pdf.js 4.x，不使用 5.x；Firefox 140 缺少 5.x 所需的
   `Map.prototype.getOrInsertComputed`。
2. 使用现代 `build/`，不要使用带 core-js polyfill 的 legacy 构建。
3. pdf.js 模块需要自己的 `navigator` / `document` 环境，因此保留
   `dsat-pdfjs-env.mjs` 和 `dsat-pdfjs-boot.mjs`。
4. 使用 fake worker 在主线程解析；当前特权沙箱没有可依赖的 Worker URL。
5. 使用 `disableFontFace: true` 按字形路径绘制，避免无浏览上下文的 inert document
   导致字体乱码。
6. 不能假定有 `ResizeObserver`；窗口变化使用 `resize`。

## 10. 源码结构

```text
src/
  index.ts                     bundle 入口
  addon.ts                     插件实例与数据
  hooks.ts                     生命周期与注册
  integration/
    item-pane.ts               条目面板、来源测试、统计和日志入口
    preferences-pane.ts        设置页注册
    preferences-script.ts      设置页交互与凭据保存
    tabs-host.ts               Zotero_Tabs 宿主
    workspace-manager.ts       工作区生命周期
  core/
    types.ts                   页面与片段模型
    document-service.ts        文档构建、缓存恢复
    text-segmenter.ts          段落、参考文献和符号处理
    translation-service.ts     翻译编排与进度
    task-queue.ts              全局调度
    cache-keys.ts              缓存身份
    prompt.ts                  提示词与版本
    view-log.ts                用户可见内存日志
  adapters/
    pdf-renderer.ts            pdf.js 导入与 Canvas 渲染
    pdf-blocks.ts              版面分析
    provider-registry.ts       来源目录与工厂
    dispatcher.ts              单来源/自动来源调度
    annotations.ts             Zotero 标注读写
    mt/                        机器翻译适配器
  storage/
    translation-cache.ts       按附件持久缓存
    credential-store.ts        DeepSeek 安全存储
    usage-stats.ts             用量统计
  ui/
    workspace-view.ts          工作区交互
    translated-page.ts         译文 Canvas
    text-layer.ts              文本层与标注层
    log-dialog.ts              日志详情
    stats-dialog.ts            统计配置
addon/                         静态资源、FTL、设置页与 pdf.js
scripts/                       构建、打包、版面和校验脚本
test/                          Zotero 内启动测试
docs/                          当前文档与历史验证报告
```

注意：`pdf-blocks.ts` 在当前源码中位于 `src/adapters/`，不是 `src/core/`。

## 11. 测试现状

当前 `test/` 只有启动测试。缓存、队列、来源调度、标注坐标、编辑模式和版面算法
主要依赖专项脚本与人工真机验证。发布前至少执行：

1. `npx tsc --noEmit`
2. `npm run lint:check`
3. `node scripts/check-response-validation.mjs`
4. 真实 Zotero 中导入搜索版和扫描版 PDF
5. DeepSeek、一个免费来源、一个本地来源的真实翻译
6. 翻页、取消、重试、重启恢复、清缓存、编辑区块和标注

更完整的当前缺口见 [current-status.md](current-status.md)。
