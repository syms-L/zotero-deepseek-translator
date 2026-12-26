# Strings resolved through getString() from TypeScript code.
# zotero-plugin-scaffold automatically prefixes every message id with
# "deepseek-translator-", so the ids below are written without the prefix.

plugin-name = DeepSeek Academic Translator
startup-ready = DeepSeek Academic Translator { $version } is ready
shutdown-done = DeepSeek Academic Translator stopped

# Item pane section body
item-no-pdf = This item has no PDF attachment.
item-no-pdf-hint = Attach a PDF to the item, then reopen this entry to translate it.
item-pdf-selected = PDF attachment: { $title }
item-multiple-pdfs = { $count } PDF attachments found. The first one is used for now.
item-status-idle = Text not extracted yet.
item-status-extracted = { $pages } page(s) extracted.
item-open-workspace = Open the translation workspace
sidebar-toggle-tooltip = Show or hide the sidebar
workspace-open-preferences-tooltip = Open plugin settings

# Translation workspace
workspace-prev = Previous page
workspace-next = Next page
workspace-page-of = / { $total } pages
workspace-sync-scroll = Sync scrolling
workspace-pane-source = Original
workspace-pane-target = Translation
workspace-extracting = Extracting text from the PDF...
workspace-status-partial = Extracted with warnings - see the debug log
workspace-status-blank-pages = { $count } page(s) contained no text
workspace-page-empty = This page contains no text.
workspace-segment-pending = Not translated yet
workspace-error-title = Text extraction failed
workspace-error-body = The text of this PDF could not be read. See the debug log for details.
workspace-error-scanned = This PDF has no text layer, so there is nothing to translate. It looks like a scanned document, which this version does not support yet.
workspace-error-render = This page could not be rendered. See the debug log for details.
workspace-translate-page = Translate this page
workspace-translate-page-tooltip = Translate the current page; click again while running to cancel
workspace-translation-not-loaded = Click “Translate this page” to build the translation. The document is not pre-read before the first translation, so native Reader interaction stays responsive.
workspace-cancel = Cancel
workspace-cancel-background = Stop pre-translation
workspace-retry-failed = Retry failed segments
workspace-edit = Edit
workspace-edit-done = Done editing
workspace-edit-tooltip = Show layout blocks and correct missed or incorrect classification
workspace-edit-done-tooltip = Exit edit mode and apply the block changes
workspace-edit-hint = Select dashed blocks, then choose "Done editing" to translate them. Click a translated block to toggle the original text.
workspace-only-translation = Translation only
workspace-side-by-side = Side by side
workspace-only-translation-tooltip = Hide the native PDF and show only the translation
workspace-side-by-side-tooltip = Restore the original and translated pages
workspace-export-pdf-tooltip = Export native vector translated PDF (Chinese / Bilingual)
workspace-auto-translate = Auto translate
workspace-auto-translate-tooltip = Translate each newly selected page automatically
workspace-fit-page = Fit page
workspace-fit-page-tooltip = Restore the translation zoom to fit the pane
workspace-sync-zoom-tooltip = Zoom the original and translation together while keeping both reading positions aligned
workspace-annotate-highlight = Highlight
workspace-annotate-note = Note
workspace-annotate-note-placeholder = Note text
workspace-annotate-save = Save
workspace-annotation-added = Annotation added
workspace-annotation-failed = Could not add the annotation - see the debug log
workspace-source-set = Translation source: { $label }
workspace-queue-running = translating { $count } page(s)
workspace-queue-waiting = { $count } page(s) queued
workspace-queue-background = { $count } page(s) pre-translating
workspace-progress = { $done }/{ $total } segment(s) translated
workspace-progress-failed = { $done }/{ $total } segment(s) translated ({ $failed } failed)
workspace-segment-translating = Translating…
workspace-segment-failed = Translation failed
workspace-formula-label = Formula (kept as-is)
workspace-images-notice = This page contains { $count } image(s)/figure(s) - see the original page on the left.
workspace-no-key = No API key configured yet. Add one under Settings → DeepSeek Translator.
reader-translation-toggle = Show or hide the translated text pane
reader-selection-loading = Translating the selected text…
reader-selection-too-long = The selection is too long. Shorten it to { $count } characters or fewer.
reader-selection-failed = Selection translation failed:

# Item pane (common actions and statistics)
item-open-preferences = Plugin settings
item-auto-translate-toggle = Auto-translate page
item-prefetch-toggle = Pre-translate neighbors
item-translate-references-toggle = Translate references
item-test-sources = Test sources
item-test-summary = { $ok } available, { $fail } unavailable:
item-test-status-ok = OK
item-test-status-fail = Unreachable
item-stats-settings = Statistics settings
item-stats-summary-chars = { $chars } characters translated
item-stats-summary-requests = { $requests } request(s) in total
item-stats-summary-failures = { $failures } failure(s) in total
item-stats-attachment = This document: { $done }/{ $total } segments translated
item-stats-attachment-failed = This document: { $done }/{ $total } translated, { $failed } failed
item-cache-info = Cache: { $entries } segment(s) ({ $size })
item-cache-loading = Reading the cache…
item-cache-clear = Clear cache
item-cache-cleared = Cache cleared
item-stats-reset = Reset statistics
item-stats-reset-done = Statistics reset

# Translation log (sidebar strip + details dialog)
log-page-start = Translating page { $page } ({ $provider })
log-page-done = Page { $page } done: { $done }/{ $total } segments
log-page-cancelled = Page { $page } translation cancelled
log-segment-failed = Segment { $ordinal } on page { $page } failed: { $message }
log-page-fatal = Page { $page } aborted: { $message }
item-log-title = Log
item-log-detail = Details
item-log-counts = { $info } info · { $error } error
item-log-empty = No entries yet
log-dialog-title = Translation log
log-dialog-clear = Clear
log-dialog-close = Close

# Statistics dialog
stats-dialog-title = Translation statistics
stats-dialog-target = Scope
stats-dialog-target-all = All translations
stats-dialog-target-attachment = This document
stats-dialog-attachment-none = No attachment document to measure yet
stats-dialog-metric = Metric
stats-dialog-metric-chars = Characters
stats-dialog-metric-requests = Requests
stats-dialog-metric-failures = Failures
stats-dialog-since = since { $since }
stats-dialog-providers = Usage by source
stats-dialog-provider-line = { $chars } chars · { $requests } request(s)
stats-dialog-close = Close

# Diagnostics
diagnostics-title = DeepSeek Translator - environment check
diagnostics-summary = { $ok } of { $total } capabilities available
diagnostics-available = AVAILABLE
diagnostics-missing = MISSING
diagnostics-logged = Full report written to the debug log

# Preferences pane
prefs-title = DeepSeek Translator
reset-done = DeepSeek Translator settings were restored to their defaults.
