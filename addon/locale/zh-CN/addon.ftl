# 通过 TypeScript 中的 getString() 解析的字符串。
# zotero-plugin-scaffold 会自动为每个消息 id 加上 "deepseek-translator-" 前缀，
# 因此这里写的 id 不带前缀。

plugin-name = DeepSeek 学术翻译
startup-ready = DeepSeek 学术翻译 { $version } 已就绪
shutdown-done = DeepSeek 学术翻译已停止

# 条目面板正文
item-no-pdf = 该条目没有 PDF 附件。
item-no-pdf-hint = 请先为该条目添加 PDF 附件，然后重新打开此入口进行翻译。
item-pdf-selected = PDF 附件：{ $title }
item-multiple-pdfs = 发现 { $count } 个 PDF 附件，目前使用第一个。
item-status-idle = 尚未提取文本。
item-status-extracted = 已提取 { $pages } 页。
item-open-workspace = 打开翻译工作区
sidebar-toggle-tooltip = 显示或隐藏侧栏
workspace-open-preferences-tooltip = 打开插件设置

# 翻译工作区
workspace-prev = 上一页
workspace-next = 下一页
workspace-page-of = / 共 { $total } 页
workspace-sync-scroll = 同步滚动
workspace-pane-source = 原文
workspace-pane-target = 译文
workspace-extracting = 正在从 PDF 提取文本…
workspace-status-partial = 提取完成，但有告警（详见调试日志）
workspace-status-blank-pages = 有 { $count } 页没有文本
workspace-page-empty = 本页没有文本。
workspace-segment-pending = 尚未翻译
workspace-error-title = 文本提取失败
workspace-error-body = 无法读取该 PDF 的文本，详情见调试日志。
workspace-error-scanned = 该 PDF 没有文本层，没有可翻译的内容。它看起来是扫描件，当前版本尚不支持。
workspace-error-render = 该页面渲染失败，详情见调试日志。
workspace-translate-page = 翻译本页
workspace-translate-page-tooltip = 翻译当前页；翻译进行中时再次点击可取消
workspace-translation-not-loaded = 点击“翻译本页”生成译文。为避免阻塞原生 Reader，首次翻译前不会预读整篇文档。
workspace-cancel = 取消
workspace-cancel-background = 停止预翻译
workspace-retry-failed = 重试失败段
workspace-edit = 编辑
workspace-edit-done = 完成编辑
workspace-edit-tooltip = 显示版面区块，并手动纠正漏识别或误识别的内容
workspace-edit-done-tooltip = 退出编辑模式并应用当前区块修改
workspace-edit-hint = 选择虚线区块后点“完成编辑”翻译；点击译文区块可切换原文。
workspace-only-translation = 仅译文
workspace-side-by-side = 原文对照
workspace-only-translation-tooltip = 隐藏原生 PDF，仅显示译文
workspace-side-by-side-tooltip = 恢复原文与译文对照
workspace-export-pdf-tooltip = 导出原生矢量翻译 PDF（纯中文 / 双语对照）
workspace-auto-translate = 自动翻译
workspace-auto-translate-tooltip = 切换到新页面时自动翻译
workspace-fit-page = 自适应页面
workspace-fit-page-tooltip = 将译文缩放恢复到自适应页面
workspace-sync-zoom-tooltip = 同步缩放原文和译文，并保持两栏阅读位置
workspace-annotate-highlight = 高亮
workspace-annotate-note = 便签
workspace-annotate-note-placeholder = 输入便签内容…
workspace-annotate-save = 保存
workspace-annotation-added = 已添加注释
workspace-annotation-failed = 添加注释失败（详见调试日志）
workspace-source-set = 翻译来源：{ $label }
workspace-queue-running = 正在翻译 { $count } 页
workspace-queue-waiting = 排队 { $count } 页
workspace-queue-background = 后台预翻译 { $count } 页
workspace-progress = 已翻译 { $done }/{ $total } 段
workspace-progress-failed = 已翻译 { $done }/{ $total } 段（{ $failed } 段失败）
workspace-segment-translating = 翻译中…
workspace-segment-failed = 翻译失败
workspace-formula-label = 公式（保留原文）
workspace-images-notice = 本页含 { $count } 处图片/图表，请见左侧原文。
workspace-no-key = 尚未配置 API Key，请在「设置 → DeepSeek 翻译」中填写。
reader-translation-toggle = 显示或隐藏译文右栏
reader-selection-loading = 正在翻译所选文本…
reader-selection-too-long = 所选文本过长，请缩短到 { $count } 个字符以内。
reader-selection-failed = 划词翻译失败：

# 条目侧栏（常用功能与统计）
item-open-preferences = 插件设置
item-auto-translate-toggle = 自动翻译当前页
item-prefetch-toggle = 自动预翻译相邻页
item-translate-references-toggle = 翻译参考文献
item-test-sources = 测试来源
item-test-summary = { $ok } 个可用，{ $fail } 个不可用：
item-test-status-ok = 可用
item-test-status-fail = 不可用
item-stats-settings = 统计设置
item-stats-summary-chars = 累计翻译 { $chars } 字符
item-stats-summary-requests = 累计 { $requests } 次请求
item-stats-summary-failures = 累计 { $failures } 次失败
item-stats-attachment = 本附件已翻译 { $done }/{ $total } 段
item-stats-attachment-failed = 本附件已翻译 { $done }/{ $total } 段（{ $failed } 段失败）
item-cache-info = 缓存 { $entries } 段（{ $size }）
item-cache-loading = 正在读取缓存…
item-cache-clear = 清理缓存
item-cache-cleared = 缓存已清理
item-stats-reset = 清零统计
item-stats-reset-done = 统计已清零

# 翻译日志（侧栏精简条 + 详情窗口）
log-page-start = 开始翻译第 { $page } 页（{ $provider }）
log-page-done = 第 { $page } 页完成：{ $done }/{ $total } 段
log-page-cancelled = 第 { $page } 页翻译已取消
log-segment-failed = 第 { $page } 页第 { $ordinal } 段失败：{ $message }
log-page-fatal = 第 { $page } 页翻译中止：{ $message }
item-log-title = 日志
item-log-detail = 详细信息
item-log-counts = 信息 { $info } · 错误 { $error }
item-log-empty = 暂无日志
log-dialog-title = 翻译日志
log-dialog-clear = 清空
log-dialog-close = 关闭

# 统计设置窗口
stats-dialog-title = 翻译统计
stats-dialog-target = 计算对象
stats-dialog-target-all = 全部翻译
stats-dialog-target-attachment = 本附件
stats-dialog-attachment-none = 当前没有可统计的附件文档
stats-dialog-metric = 统计口径
stats-dialog-metric-chars = 字符数
stats-dialog-metric-requests = 请求次数
stats-dialog-metric-failures = 失败次数
stats-dialog-since = 自 { $since } 起
stats-dialog-providers = 各来源用量
stats-dialog-provider-line = { $chars } 字符 · { $requests } 次
stats-dialog-close = 关闭

# 环境自检
diagnostics-title = DeepSeek 学术翻译 - 运行环境自检
diagnostics-summary = 可用能力 { $ok }/{ $total }
diagnostics-available = 可用
diagnostics-missing = 缺失
diagnostics-logged = 完整报告已写入调试日志

# 设置面板
prefs-title = DeepSeek 翻译
reset-done = DeepSeek 翻译设置已恢复为默认值。
