# Phase 2 verification record

> **Historical record:** This file records the Phase 2 build and its 2026-10-09
> evidence. It is not a verification report for version 0.9.16. See
> [../current-status.md](../current-status.md) for the current implementation
> status and known gaps.

Date: **2026-10-09**
Host: Windows x64, Zotero **10.0.6**
Artifact under test: development build of the add-on (identical to the shipped
code except `__env__`), loaded into a dedicated development profile

Test document: `towards-adaptive-multi-robot-systems-self-organization-and-self-adaptation.pdf`
(user-supplied, 24 pages, searchable, two-column layout, contains formulas,
citations and a reference list)

All numbers below come from a real Zotero run; the raw debug log was captured
with `-ZoteroDebugText` and has been trimmed to the relevant lines.

---

## 1. Extraction result

```
[pdf][info] extracting text for attachment 1/Y5AVWQIW
[pdf][info] extracted 24 page(s) from 1/Y5AVWQIW in 233 ms (strategy=page-split, blank=0, chars=113133)
[document][info] built document for 1/Y5AVWQIW: 24 page(s), segmenter v1, segments=229
[dev-verify][info] VERIFY attachment=1/Y5AVWQIW pages=24 strategy=page-split totalPages=24 extractedPages=24 blank=0 repeatedLines=0 segments=229 ms=254
```

**This retires the biggest risk from phase 0 (R2).** The form-feed page
separator emitted by `Zotero.PDFWorker.getFullText()` produced exactly one chunk
per page: `24 == totalPages == extractedPages`, no fallback, no blank pages.

## 2. Page-by-page record

First 12 pages plus the last page, as logged by the harness:

| Page | Chars | Segments | First characters (whitespace collapsed)                                                                        |
| ---- | ----- | -------- | -------------------------------------------------------------------------------------------------------------- |
| 1    | 3491  | 9        | Towards adaptive multi-robot systems: selforganization and self-adaptation CHRISTOPHER-EYK HRABIA, MARCO LÜTZE |
| 2    | 4636  | 7        | The aim of this article is to identify ways, mechanisms, and approaches …                                      |
| 3    | 4991  | 5        | The research about emergence has a long history and has diverse scientific roots …                             |
| 4    | 4563  | 7        | (Bashyal & Venayagamoorthy, 2008; Goodrich et al., 2011). One refers to 'assistive swarming' …                 |
| 5    | 5074  | 5        | robust systems that maintain their structure and feature a high level of adaptation …                          |
| 6    | 4564  | 11       | underlined that the impact on software maintenance of self-adaptive systems …                                  |
| 7    | 5344  | 3        | architecture. The core practices are goal-driven requirements determination …                                  |
| 8    | 4956  | 5        | approach requires the occurrence of errors. These can be problematic …                                         |
| 9    | 5257  | 3        | support the development of adaptive systems that are able to deal with uncertainty …                           |
| 10   | 5253  | 3        | selecting the mechanism itself from given goals …                                                              |
| 11   | 4648  | 7        | inspired services implementing basic bio-inspired mechanisms …                                                 |
| 12   | 4848  | 5        | challenge is the formulation of an adequate utility function …                                                 |
| 24   | 5920  | 15       | Nagpal, R. 2002. Programmable self-assembly using biologically-inspired multiagent control …                   |

Page 1 matches the actual title and author line; page 24 is the reference list.
Page numbers, order and boundaries are therefore correct, spot-checked well
beyond the five pages the acceptance criteria ask for.

Character counts are consistent (3.5k–5.9k per page), which is what a uniform
two-column paper should look like, and total 113,133 characters.

## 3. Dual-pane workspace

The harness opened the workspace for the imported attachment and then inspected
the live DOM:

```
[workspace-host][info] installed restoreState hook for tab type "deepseektranslator"
[workspace-host][info] opened workspace tab deepseek-translator-ws-1 for attachment 1
[workspace][debug] rendered attachment 1 page 1 (9 segment(s))
[dev-verify][info] VERIFY openWorkspace -> true
[dev-verify][info] VERIFY dom container=tab-content root=div pageInput=1 pageLabel="/ 共 24 页" sourceParagraphs=9 sourceChars=3483 targetSegments=9 status="就绪"
```

Interpretation:

| Observation                                      | Meaning                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `container=tab-content`, `root=div`              | the workspace really mounted inside a Zotero main-window tab, not a fallback surface |
| `pageLabel="/ 共 24 页"`, `status="就绪"`        | the view rendered, the Chinese locale resolved, and the total page count is correct  |
| `sourceParagraphs=9`, `sourceChars=3483`         | the left pane holds the complete page-1 text                                         |
| `targetSegments=9`                               | the right pane shows one clearly-marked "not translated yet" block per segment       |
| no error/exception lines from any of our modules | the pipeline and the tab host ran clean                                              |

## 4. Findings that need to be written down

1. **`Zotero_Tabs` tab types must not contain a hyphen.** `parseTabType()` splits
   on the first `-`, so a type of `deepseek-translator` would be looked up as
   `deepseek`. The type used is `deepseektranslator`.
2. **A custom tab type needs a `restoreState` hook.** Zotero's session restore
   does `let { itemID } = await hook(...)`; without a hook the fallback resolves
   to `undefined` and Zotero throws while restoring a session that contained our
   tab. A minimal hook returning `{ itemID: null }` is installed at startup and
   was confirmed in the log.
3. **Hyphenation at line breaks is lost by the PDF worker.** The paper's title
   is "self-organization and self-adaptation" but page 1 extracts as
   "selforganization". This is upstream behaviour of the text extractor, not of
   our code; it affects translation quality for words split across lines. It is
   recorded here as a known limitation to address in the text post-processing
   work rather than silently accepted.
4. **Printed page labels are still `null`.** The model distinguishes the three
   kinds of page number, but the document's own printed numbering and Zotero's
   page-label feature need reader-side APIs, which are not wired up in stage 2.
   The UI falls back to the physical page number.
5. Extraction took **233 ms** for 24 pages and the whole document holds 229
   segments, so nothing here is heavy enough to need a worker for a typical paper.

## 5. Not verified

1. **Clicking the item pane entry in a production build.** The harness opens the
   workspace programmatically; the user-facing click path needs the two-click
   manual check (item pane → "打开翻译工作区").
2. **Sync scrolling.** Both scroll containers are exercised, but whether the
   proportional mirroring feels right cannot be judged from a log.
3. **A scanned PDF.** The user asked to skip it; the "no text layer" detection
   path is implemented and unit-level reviewable but has not run against a real
   scanned file.
4. **Restart with the workspace tab open.** Session restore now has the hook it
   needs, but a save/restore cycle was not exercised; Zotero writes the session
   on a clean exit, which the harness does not perform.
5. macOS / Linux.

---

## 6. Follow-up: the layout defect reported after delivery

**Symptom.** After installing the XPI the user saw the workspace, but the
original text and the translation were **stacked vertically** instead of sitting
side by side - the toolbar items were also left-packed, i.e. the plugin
stylesheet was not in effect at all.

**Diagnosis (measured, not guessed).**

| Experiment                                              | Result                                                                                                                                                    |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unpacked add-on in a development profile                | `panes.display=flex flexDirection=row pane1.width=500 pane2.width=500 pane1.top=45 pane2.top=45` - correct                                                |
| Manually packed `.xpi` (jar rootURI) in a fresh profile | `stylesheet loaded`, `rules=27`, layout correct - so packaging and `chrome://` resolution are fine                                                        |
| Reading the user's profile                              | pane preference and `sidebarState` for tab type `deepseektranslator` exist, but `extensions.json` has no entry - the add-on had run as a temporary add-on |

The plugin version was still **0.1.0** in this delivery, i.e. identical to the
stage-1 build whose `styles.css` contained no workspace rules at all. Gecko keys
its chrome resource cache on the add-on version, so an unchanged `chrome://`
URL served by an unchanged version can resolve to the previous stylesheet.

**Fixes.**

1. **Structural layout is now applied inline** (`display`, `flex-direction`,
   sizes, `overflow`) instead of relying on the stylesheet. A missing, stale or
   overridden stylesheet can no longer collapse the two-column layout; colours,
   typography and the "not translated yet" styling still come from
   `addon/content/styles.css`.
2. **Stylesheet load failures are now visible**: the loader logs
   `stylesheet loaded` or `stylesheet FAILED to load`, and the environment check
   (运行环境自检) gained a `plugin stylesheet` entry reporting the rule count or
   the failure reason.
3. **Version bumped to 0.2.0** so caches are invalidated on install.

**Evidence that the fallback works.** The XPI was rebuilt with `styles.css`
deliberately removed, and the workspace still laid out correctly:

```
[lifecycle][error] stylesheet FAILED to load: chrome://deepseek-translator/content/styles.css
VERIFY layout panes.display=flex panes.flexDirection=row panes.width=1000 pane1.width=500 pane1.top=44 pane2.top=44 pane2.width=500
VERIFY dom ... sourceParagraphs=9 sourceChars=3483 targetSegments=9 status="就绪"
```

---

## 7. Revision: the left pane now shows the real PDF page (user request)

The user asked for the left side to be the PDF's own page rather than reflowed
extracted text, with the right side mirroring it in Chinese. Option B was
agreed: render the page ourselves, keep the right pane as ordered paragraphs.

**Verified facts that shaped the implementation**

| Question                                                     | Answer (measured)                                                                                                                              |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Is there a Zotero API to render a page or get text geometry? | No. The worker has `getPages`/`renderArea` internally but they are not callable; `renderAttachmentAnnotations` only renders annotation images. |
| Does a plain `<browser>` render a PDF file?                  | No: `currentURI=about:blank`, `isPDFJSBrowser=false`, no `PDFViewerApplication`.                                                               |
| Does pdf.js work from the add-on sandbox?                    | Yes, with the boot module described below: `pdf.js 4.10.38 loaded`, `opened 1/Y5AVWQIW: 24 page(s) in 5 ms`, `rendered page 1 at 679x960`.     |

**Result in the real application**

```
[pdf-renderer][info] pdf.js 4.10.38 loaded from the plugin bundle
[pdf-renderer][info] opened 1/Y5AVWQIW with pdf.js 4.10.38: 24 page(s) in 5 ms
[workspace][debug] pdf page 1 rendered at 679x960
VERIFY canvas width=1358 height=1920 cssWidth=679px sampledPixels=12222 inkedPixels=2647
VERIFY layout panes.display=flex panes.flexDirection=row pane1.width=720 pane2.width=720
```

`inkedPixels=2647` is the point of this section: nine rows spread over the page
contain real dark pixels, so a rendered page is genuinely on the canvas and not
an empty element of the right size.

**Five problems that had to be solved** (details in docs/architecture.md, D7):
the `legacy` pdf.js build patching globals, pdf.js running in its own module
global, plugins being unable to import Firefox modules, no dependable Worker
URL, and pdf.js 5.x requiring a `Map` method Firefox 140 lacks.

**Still open after this revision**

1. The right pane still shows "尚未翻译" - the Chinese content is stage 3
   (DeepSeek provider), for which the API key has already been verified working.
2. The page is rendered fit-to-width only; zoom controls are not implemented.
3. Sync scrolling now pairs the canvas container with the text pane and has not
   been judged visually.

---

## 8. Follow-up: garbled page text and the item pane

Two problems reported after the 0.2.0 build.

### 8.1 The rendered page was legible-but-gibberish

The page came out with the correct layout, the correct figures and **wrong
glyphs everywhere** - every character replaced by a fallback shape.

Diagnosis: pdf.js installs a PDF's embedded fonts through `document.fonts`, and
the module global it runs in only had an inert `createHTMLDocument()` document,
which has no browsing context and therefore no FontFaceSet. Inspecting the PDF
showed it embeds 26 Type1 fonts (`/Type1` x26, `/FontFile` x14), so the fonts
were present and simply could not be installed.

First attempt - share the main window's FontFaceSet with pdf.js and
synthesise a `fonts` property - **did not help**: the canvas belongs to a
different document, so fonts registered elsewhere never apply to it. Ink
sampling still showed content and the exported PNG still showed boxes, which is
exactly why the page is exported and inspected instead of trusted.

Fix: `getDocument({ disableFontFace: true })`. pdf.js then draws each glyph from
its embedded outline as a canvas path. No FontFace, no `document.fonts`, no
`<style>` injection - and the exported page for the test PDF is now typographically
correct, including italics and the DOI footer.

### 8.2 The item pane looked overlapped

The screenshot showed controls from another translation plugin drawn over our
buttons. Measured in a real run:

```
VERIFY section pane="deepseek-academic-translator@…-item-pane" tag=item-pane-custom-section
       top=1130 height=134 bodyClient=100 bodyScroll=100 isOurs=true
```

`bodyClient == bodyScroll` means our content fitted its box exactly, so the
overlapping rows ("选区/拼接模式/清空/源文本·结果·两者") belong to
zotero-pdf-translate, which is installed in the user's profile.

Even so, a body that grows after Zotero measured it would spill into the next
section, so our own section was made defensive: the extraction status moved from
the body into the section header (`setSectionSummary`), the attachment title is
now a single ellipsised line, and the body is down to two rows
(`height=88 bodyClient=54 bodyScroll=54`).
