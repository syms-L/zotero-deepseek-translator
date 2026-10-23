# Phase 3 verification record

> **Historical record:** This file collects live DeepSeek and layout tests from
> 2026-10-09/10, including later 0.8.x follow-ups. Its results do not verify the
> new edit mode, annotations, symbol placeholders, or other 0.9.16 changes. See
> [../current-status.md](../current-status.md) for the current status.

Date: **2026-10-09**
Host: Windows x64, Zotero **10.0.6**
Artifact: development build of the add-on (identical to the shipped code except
`__env__`), loaded into a dedicated development profile

Test documents:

| File                                                   | Why                          |
| ------------------------------------------------------ | ---------------------------- |
| `towards-adaptive-multi-robot-systems-…pdf` (24 pages) | prose-heavy review; baseline |
| `s42003-024-07267-2.pdf` (11 pages, user-supplied)     | formulas and many images     |

Everything below is from real runs against the live DeepSeek API. No mocked
responses are used for the results in this file.

---

## 1. What stage 3 added

- `TranslationProvider` interface; `DeepSeekProvider` implements it over the
  OpenAI-compatible `POST /chat/completions`.
- Retry/timeout/cancellation live in one place: `Zotero.HTTP.request` is called
  with `successCodes: false` and `errorDelayMax: 0` so the plugin, not Zotero,
  owns retrying.
- Error classification (`src/core/errors.ts`) mapped from the documented
  DeepSeek statuses 400/401/402/422/429/5xx, with exponential backoff, jitter and
  `Retry-After` support.
- A page is translated on demand with a small worker pool (default 3), real
  cancellation, per-segment state and per-page progress.
- The API key is stored through `Zotero.OSKeyStore` when the platform keystore
  is usable, and the fallback is reported as **unencrypted** rather than
  misrepresented.

## 2. End-to-end results

```
[deepseek][debug] response in 600 ms: model=deepseek-flash finish=stop chars=19 prompt=391 completion=10
[deepseek][debug] response in 2055 ms: model=deepseek-flash finish=stop chars=543 prompt=718 completion=286
[translation] translation finished done=9/9 failed=0        (review paper, page 1)
[translation] translation finished done=12/12 failed=0      (biology paper, page 1)
[translation] translation finished done=73/73 failed=0      (biology paper, page 8, the densest page)
```

Sample of the actual output:

| Source                                                     | Translation                                           |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| `Towards adaptive multi-robot systems: selforganization …` | 迈向自适应多机器人系统：自组织与自适应                |
| `Abstract`                                                 | 摘要                                                  |
| `The development of complex systems ensembles that opera…` | 复杂系统集合在不确定环境中的运行开发是一项重大挑战。… |

## 3. Formula and image handling (the user's request)

The biology paper has equations and figures on almost every page. The page model
classifies each block, and the classification was verified page by page:

```
VERIFY page 1: segments=12 formulas=0 images=1
VERIFY page 2: segments=6  formulas=0 images=24
VERIFY page 5: segments=21 formulas=0 images=10
VERIFY page 8: segments=78 formulas=5 images=0
VERIFY page with most formulas: 8 (5)
```

Formulas are **not sent to the model**; they are shown verbatim and labelled. The
five detected on page 8:

```
VERIFY formula kept verbatim: "dt 1⁄4 v!iðtÞ 1⁄4 v0ðcosðφiÞ; sinðφiÞÞ ð1aÞ"
VERIFY formula kept verbatim: "d φ!"
VERIFY formula kept verbatim: "Fi;φðtÞ þ"
```

Note the mangled symbols (`1⁄4` is `=`, `ð` is `(`): that is how the PDF's
symbol-font encoding reaches the text layer. Sending such a string to a
translation model would produce confident nonsense - which is precisely why the
segmentation keeps it out and why the original page stays visible on the left.

Images cannot be translated, so the translation pane states how many the page
contains instead of silently dropping them:
`本页含 24 处图片/图表，请见左侧原文。`

After the fix below, a page with equations reports `done`, not `partial`:
formulas are excluded from the completeness calculation because they are
terminal by design.

## 4. Defects found during this verification

| #   | Defect                                                                                                                                                                                                                                         | Fix                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Every request failed** with "network"; the real error was `TypeError: this._requestInternal is not a function`. `Zotero.HTTP.request` was extracted into a local variable, so `this` was lost - it is an object method, not a free function. | call `Zotero.HTTP.request(...)` as a method; the missing `noRetryOnThrottle` typing is handled with a cast and a comment |
| 2   | A page containing an equation reported `partial` forever, because `formula` segments never reach `done`.                                                                                                                                       | completeness is computed over prose segments only                                                                        |
| 3   | `noRetryOnThrottle` is absent from `zotero-types` although it exists in Zotero 10                                                                                                                                                              | documented cast at the single call site instead of disabling type checking                                               |

Defect 1 is the reason this stage was verified against the live API instead of
with a mock: a mock would have passed and the feature would have been broken.

## 4b. API key storage verified

The settings pane gained a minimal API section (base URL, model, key with
save/clear/test) because without it the feature is unusable - the full settings
panel is stage 6. The key is not a plain preference: it is encrypted through
`Zotero.OSKeyStore`.

Round-trip verified in the real application with a throwaway value:

```
[credentials][info] API key stored encrypted via Zotero.OSKeyStore
VERIFY key storage: encrypted=true prefix=oskv1: roundTrip=true
[credentials][info] API key cleared
```

`encrypted=true` with the `oskv1:` prefix and a successful decrypt proves the
platform keystore (DPAPI on this Windows host) is really being used, not just
that the API exists. The test value was cleared afterwards; the account's real
key was never written to any project file and was deleted from the development
profile after testing.

## 4c. The translation now keeps the original layout

The right pane used to be a list of paragraphs. It is now a _page_: Chinese drawn
into the same boxes, at the same positions, with the same column structure and
roughly the same type size, and with the figures copied from the original page.

That needed positioned blocks, which Zotero's flat per-page text cannot provide,
so extraction was moved to pdf.js (`src/adapters/pdf-blocks.ts`). Text items are
grouped into lines, lines into paragraphs/columns, and images are located by
walking the operator list and tracking the current transformation matrix.

Evidence from the real run (biology paper, 11 pages):

```
[pdf][info] extracted 11 page(s) … (strategy=pdfjs-blocks, blank=0, chars=69911,
            blocks=370, images=31)
[workspace][debug] translated page 1: blocks=15 figures=1 (reflowed)
[translation] translation finished done=15/15 failed=0
```

The rendered result was exported to PNG and inspected: the Chinese title sits
where the original title was, the abstract fills the same column at the same
width, the DOI stays verbatim, the author line and affiliations stay in place,
and the figure region is copied from the original page.

Two defects were found and fixed by looking at that export rather than trusting
the DOM:

| #   | Defect                                                                                                                                                                      | Fix                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 4   | Every block was placed mirrored vertically (title at the bottom). The viewport transform already flips pdf.js's y-up space, and the code negated the result a second time.  | use the transformed y directly                                                      |
| 5   | The exported page showed partially translated content. The view only redrew itself when _its own_ button started the translation, so any other caller left a stale picture. | the translation service now publishes page updates; the view subscribes and redraws |

Exporting the canvas to PNG is now part of the development harness
(`verify-translated.png`), because a DOM inspection cannot tell a correct layout
from a mirrored one.

### Two-column layout

The first export still had a scrambled body: the Chinese was drawn across the
whole page instead of inside two columns. Measuring the blocks showed why -
almost every block was 521 pt wide on a 595 pt page, i.e. the two columns had
been merged into single lines.

| #   | Defect                                                                                                                                                                                                        | Fix                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 6   | Rows of a two-column page were merged into one line spanning the gutter, because the split was decided with a fixed gap threshold that the observed ~10–40 pt gutter sometimes fell below.                    | decide per row: split at the row's largest horizontal gap only when that gap is wider than 1.2 em _and_ falls in the middle 30–70 % of the page. A title stays one run (its largest gap is a word space), a two-column row is split. |
| 7   | Even after splitting, paragraphs did not re-form: lines alternate left, right, left, right, so grouping them in page order made _every_ line switch column and become its own block (122 blocks on one page). | group lines per column first, merge paragraphs inside a column, then order the blocks for reading.                                                                                                                                   |

Measured on page 3 of the biology paper:

```
before: segments=122  columns: -1=23 0=60 1=61   (blocks 521 pt wide)
after:  segments=24   columns: 0=12 1=12         (blocks 255 pt wide)
        block 3  col=0 x=39.7  w=255.3 h=160.1   (a whole paragraph)
        block 13 col=1 x=306.1 w=255.2 h=363.7
```

The re-exported page now shows two columns of Chinese with headings, formulas and
the footer in their original places and no overlapping text.

### Rendering: the original page is the background

Three further problems showed up on formula-heavy and unusually laid-out pages,
and they all had the same root cause: the translated page was being **drawn from
scratch**, so anything not perfectly re-typeset looked wrong.

| #   | Defect                                                                                                                                           | Fix                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| 8   | Equations were re-drawn from the text layer and came out as convincing nonsense (`1⁄4` is "=", `ð` is "(" in this PDF's encoding).               | never re-draw mathematics: equations are taken from the original page |
| 9   | Copying a narrow strip around each equation dragged neighbouring prose along, and copying the whole column strip turned the page into a collage. | stop copying strips entirely                                          |
| 10  | Long tokens (a formula, a DOI) had no break opportunity and were drawn outside their column.                                                     | tokens wider than the box are broken by character                     |

The renderer now works the other way round, which removes the whole class of
problems:

1. the **original rendered page is the background**, so equations, figures,
   symbols, rules and everything else keep exactly the typesetting and relative
   position they had;
2. every block **that has a translation** is erased and the Chinese is drawn into
   the same rectangle, shrunk to fit rather than reflowed;
3. blocks **without a translation** are left untouched, so the page itself shows
   what is translated and what is not.

This is also the honest answer to "formulas do not need translating, paste them
as they are": they are never copied, re-typed or sent to the model - they simply
stay part of the page.

Two classification rules back it up: text that is symbol-mojibake is treated as
non-translatable (`looksLikeSymbolText` in text-segmenter.ts), and the rule
requires mathematical operators as well, because an earlier version flagged
ordinary strings such as `SGPADGVS/02460/18` and left English on the page.

Measured on page 8 of the biology paper: 100 blocks, 72 translated, 28 kept
verbatim, 0 failures, and the export shows the original equations in place with
Chinese prose around them.

Known limitation: on very dense pages a few small mathematical fragments are
ambiguous - too little text to classify as an equation, too little meaning to
translate - and are left as they appear in the original.

### Alignment: the translation fills the original rectangles

The overlay removed the scrambling, but the page still did not line up with the
original: Chinese says the same thing in fewer lines than English, so every block
ended early, left a white gap, and the paragraphs below drifted upwards out of
step with the original. A second problem made it worse: blocks that "did not fit"
were pushed down, moving them away from where the original text was.

| #   | Defect                                                                                                     | Fix                                                                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 11  | Translation drifted out of step with the original layout.                                                  | the leading is stretched so a block fills exactly the rectangle the original text occupied - same position, same height, fewer but more widely spaced lines |
| 12  | Blocks were pushed down when they did not fit, so a translation no longer sat where its original text was. | blocks stay at their original position; only a block that genuinely cannot fit pushes the next one down, and only by its overflow                           |

Verified on a figure-heavy page (biology paper, page 2: 19 images, a full-width
caption, two columns of body text): `translated=8 pending=0`, and the exported
page matches the original's structure - the figure block is untouched, the
caption spans the same two columns and ends at the same place, and the body
columns start and end where the original ones do.

### Follow-up: first-open failure, first-paint delay, remaining equations

Three problems reported after 0.6.0.

| #   | Symptom                                                                                                         | Cause                                                                                                                                                                                                  | Fix                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 13  | "This page could not be rendered" when a document was first opened; flipping pages back and forth made it work. | The extractor and the renderer used the **same pdf.js page object**, and extraction called `page.cleanup()` after every page - freeing the resources of a page that was being rendered at that moment. | no per-page `cleanup()` any more; resources are released with the document |
| 14  | The left page appeared slowly (seconds) when a document was opened.                                             | pdf.js runs on the **main thread** here, and extraction of an 11-page paper is ~8 s of solid CPU, which was started first and starved the first paint.                                                 | paint the page first, then extract in the background                       |
| 15  | The rendered page overflowed its pane slightly.                                                                 | The width was taken before the page grew a vertical scrollbar, so the canvas kept a scrollbar's worth of extra width.                                                                                  | a scrollbar allowance is subtracted from the target width                  |

Equations were still landing on the wrong side of the line. Text-layer
classification was improved along the lines suggested when this was reported:

- **by shape** - a line set apart from its column on both sides (indented or
  centred) and containing a mathematical symbol is an equation, even when its
  text looks like an ordinary sentence;
- **by symbol frequency** - operator-heavy text with few readable characters is
  never sent to the model, whatever its font says.

And the renderer gained a safety net that removes the whole remaining class of
problems: **a block whose translation is identical to its source is not
redrawn.** When the model echoes a fragment, that fragment needed no translation,
so the original (correctly typeset) text stays on the page instead of being
replaced by the PDF's mangled text layer.

Measured on page 8 of the biology paper: 105 blocks, 34 kept verbatim, 70
translated, 1 failed, and only 35 blocks were actually redrawn - the rest were
verified to need no replacement. The page height no longer grows, the equations
and their numbers stay exactly where they were, and the export shows no
overflow.

Remaining limitation: blocks that the model echoes, and blocks classified as
non-translatable, stay in the original language. The page therefore reads as a
mixed-language document on very technical pages - the alternative was replacing
correct mathematics with nonsense.

### Follow-up: cross-column overflow and mixed layouts

Two problems were reported after 0.7.0, and they share one root cause: the
decision "is this row one column or two?" was made per row with a fixed gap
threshold.

| #   | Symptom                                                                                                                         | Cause                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 16  | Chinese text from the left column was drawn over the right column.                                                              | A row whose text reached into the gutter was not split, producing a block whose rectangle spanned both columns; it was then translated at that width. |
| 17  | A journal cover whose "article info" and "abstract" panels sit side by side came out in the wrong order and in the wrong boxes. | Same cause: the panels' rows were not recognised as two columns.                                                                                      |

Fixes, both structural rather than threshold tuning:

1. **The gutter is estimated from the whole page** - the x position where most
   rows have their widest gap - and every row is then split _at that position_.
   A word space in a full-width heading is never mistaken for a column break,
   because the split is only made where the page as a whole says the gutter is.
   Fewer than three rows of evidence means "single column", so single-column
   pages are never split at all.
2. **A block is clamped to its own column.** Even if a line runs into the gutter,
   the block's rectangle cannot reach past the column's right edge, so its
   translation cannot be drawn over the neighbouring column.

Verified on the formula page (biology paper page 8): 88 blocks, 26 kept
verbatim, 61 of 62 prose blocks translated, and the export shows the Chinese
staying inside its column with the equations untouched.

Not verified at that point: a journal cover with side-by-side "article info" /
"abstract" panels. The item-pane fix above was reasoned from the geometry rather
than reproduced - and it turned out not to be enough. See the next section.

Known limitations of the layout mode:

1. Chinese needs more room than English in some blocks. Those are first typeset
   smaller (down to 62% of the original size) and only then push the rest of
   their column down, so nothing is clipped or overdrawn.
2. A few PDFs contain text-layer artefacts (for example a stray run of digits).
   They are kept verbatim, like formulas.

### Follow-up: the journal cover, reproduced and fixed (0.8.1 - 0.8.3)

The user supplied the PDF that showed the problem (Oh et al., _Robotics and
Autonomous Systems_ 91 (2017) 83-100). Page 1 is the layout the 0.7.0 fix only
guessed at, and it exposed three separate defects.

| #   | Symptom                                                                                                                                                                       | Cause                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 18  | The cover's "Article history:" / "Received ..." column was interleaved word by word with the abstract ("文章历史：自组织涌现模式广泛..." over two columns of unrelated text). | The page has **two** gutters: ~174-205pt between the cover's panels and ~294-311pt between the body's columns. Only the second was detected, so the panel rows were never split and each merged both panels into one block.                                                                                     |
| 19  | All four "Highlights" bullets were re-flowed into one paragraph, so four English lines became two Chinese ones that overlapped.                                               | The bullets were merged into one block (regular leading, same type size). A bullet now always starts its own block, so each keeps its marker and its rectangle.                                                                                                                                                 |
| 20  | Bullet 2 looked doubled / half-erased, and the same happened to any tightly stacked rows.                                                                                     | The renderer erased each block's box _immediately before_ drawing its own text. Blocks 7px apart with 1.5px erase padding overlap, so each box cut the top of the Chinese already drawn above it. All erases now happen before the first `fillText`. See §5 of the code comment in `src/ui/translated-page.ts`. |

The gutter model was rebuilt around what actually repeats on a printed page:

1. **Group rows by the right column's left edge, not by the gap's centre.** That
   edge is fixed by the page grid; the left column's right edge wanders (short
   last lines, headings that end early). Grouping on the wandering edge created a
   phantom gutter: "a r t i c l e | i n f o" (edge 107), "Article history: |
   Self-organised..." (205) and "1. Introduction | collaborative search..."
   (311) all contributed a gap whose left edge fell near 105, which looked like
   three rows agreeing.
2. **A gutter is the white space its rows have in common**, and it only applies
   to the rows that back it (plus a 12pt margin). The highlights box spans the
   same x range as the panel gutter further down the page; without the vertical
   gate it was cut into two unrelated halves.
3. **A row is split at every gutter it crosses**, so a page with a 3-column
   table or two different two-column bands needs no special cases.
4. **A paragraph break is also a big change of left edge** (over ~2.5em). The
   copyright notice shares its baseline with the last keyword and has the same
   type size and leading, so nothing else stopped "©2017 Elsevier B.V." from
   being appended to the keyword list.

Evidence (real Zotero 10.0.6, development profile, `.dev-profile`, Windows x64):

- Cover page: 81 text lines to 25 blocks, gutters reported as `173.9-205.4
(y 323-453, 7 rows)` and `293.6-311.5 (y 478-732, 14 rows)`, translation
  `done=25/25 failed=0`, exported canvas 886x1181 inspected at 4-20x zoom.
- No regression on the single-column paper (_The Knowledge Engineering Review_
  33, e16): the exported block dump is byte-identical before and after.
- The biology paper improved: page 2 went from 9 blocks to 6 (paragraphs that
  were split into single lines now merge), page 5 from 52 to 50, and the rows
  that had merged both columns ("predation within the school18,29,30. will try
  to attack schools from the...") are now split at the gutter.

Known limitations kept from this round:

1. The cover's narrow "article info" column is a stack of short lines, so the
   Chinese is stretched to fill each block and the keyword list reads airy. It is
   faithful to the original's vertical structure but not pretty.
2. A table page (page 14 of the same paper) now splits into table cells (67
   blocks). Each cell is a legitimate block, but nothing yet keeps a cell's
   translation inside a small cell; that needs its own look at stage 7.

### Follow-up: the page's layout model, and constraints from it (0.8.4)

Page 87 of the same paper still came out wrong: the left column's Chinese was laid
out at full page width and drawn over the right column. Reproducing it offline
(the real `extractPageLayout` against the vendored pdf.js, then a replay of
`renderTranslatedPage` with the run's real translations) showed why, and showed
that the row-level gap test was the wrong place to decide anything.

| #   | Symptom                                                                                                                              | Cause                                                                                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 21  | Three rows of the left column were merged with the right column and translated at 520pt, so their Chinese ran over the right column. | The right column's line at those baselines is nothing but a formula fragment ("∑Nk" at 351, "k=1" at 352). Requiring substantial text on _both_ sides of a gap threw those gaps away, the rows were never split, and they became full-width blocks.                                                                        |
| 22  | On the bibliography page, whole entries were merged and their blocks clamped to the left column (text cut, reading order scrambled). | `hi` - where the right column's text starts - has more than one value in a column: a bibliography label sits at 310.8 and its wrapped lines at 331.1. Both groups formed gutters, and the wrap indent had _more_ rows, so the 37pt-wide indent won and the entries' 17pt gaps failed the new "as wide as the gutter" test. |
| 23  | On the biology paper, right-column paragraphs were clamped to 9pt slivers.                                                           | The same hi-grouping produced gutters _inside_ the right column from figure-label fragments, and the constraint pass then cut paragraphs at it.                                                                                                                                                                            |

The model was made explicit instead of tuning thresholds:

1. **The page's gutters are the layout model** (`PageLayout.gutters`, logged as
   `gutters: lo-hi (y top-bottom, n rows)` for every page). Each is the white
   space its rows agree on, and it applies only to the rows that back it (±12pt),
   so a page may have several - a cover's panels, a body's two columns.
2. **A row is split at a run boundary, not at the gutter's edge.** The left
   column's line may end inside the gutter and the right column's may start with a
   fragment well past it; what matters is that the two runs are on opposite sides
   and the space between them is at least as wide as the gutter itself. That bound
   is what keeps justified full-width lines out of the split, and it holds for
   every supporting row by construction.
3. **The leftmost right-column edge is the column edge.** A later group starting
   just inside it (a hanging indent, a formula column) is spacing _within_ that
   column and is dropped, as is any group overlapping a kept gutter.
4. **The constraint pass runs against that model**: a block that still reaches
   across a gutter, with at least 24pt of content to its left, is cut back to the
   gutter - so a row that could not be split can no longer be translated at a
   width that covers its neighbour. Blocks that legitimately span the page are
   untouched: they sit in bands no gutter covers.

Evidence (real Zotero 10.0.6, development profile, Windows x64):

- Page 87: one gutter `293.6-311.5 (y 54-768, 57 rows)`, 20 blocks, 4 formulas,
  translation `done=16/16 failed=0`, and the exported 886x1181 canvas shows the
  left column's paragraph inside its column, the caption in place, and equations
  (1) and (2) with their original layout and equation numbers.
- Full-width block counts - the leak metric - per page, before to after: cover
  page 1 9 to 9 (unchanged), page 5 4 to 1, bibliography page 17 3 to 1; biology
  page 4 7 to 2, page 5 5 to 2. What remains is the running head and footer.
- The accepted cover layout is byte-identical to 0.8.3, and the single-column
  paper is byte-identical to its pre-change dump.
- The biology pages gained blocks (page 4: 31 to 47, page 5: 50 to 57) because
  rows that merged prose with figure labels and formula fragments are now split;
  the number of full-column-width paragraph blocks is unchanged (32 on page 5).

Known limitations added by this round:

1. Figure labels inside a figure ("flee", "start", "end") become tiny blocks of
   their own. They are translated like any other text; if the model changes one,
   the Chinese is drawn over the label. Treating text that sits inside an image's
   rectangle as opaque is the obvious next step, and it would also cut API calls.
2. A page with a third gutter closer than 18pt to a kept one loses that gutter.
   No such page has been seen; the threshold is there to stop in-column spacing
   from splitting a column's own text.

### Follow-up: first-line indent and tables (0.8.5)

Two more defects were reported from page 96 of the same paper.

| #   | Symptom                                                                                                                                     | Cause                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 24  | The paragraph's first-line indent was gone, so Chinese paragraphs ran together as one wall of text.                                         | The block model never recorded the indent. It is `firstLine.x0 - rect.x`, and the renderer has to both offset the first line and narrow it, or the first line wraps into the column edge.                                                              |
| 25  | A table broke the layout (the prose below it came out scrambled) and slowed translation down badly, because every cell was its own segment. | Seven table columns produced six "gutters", which is more than any prose layout has. They were treated as the page's columns: every cell became a block (89 blocks on that page), and their y-range then governed the rows around and below the table. |

Fixes:

1. **The first-line indent is part of the block model** (`PageBlock.indent`,
   `SegmentRecord.indent`). The renderer indents the first drawn line by the same
   amount (scaled, capped at a quarter of the column) and wraps it into the
   remaining width. Measured against the final rectangle, so a block clamped to
   its column cannot gain an indent it never had.
2. **A band with three or more gutters is a table**, and a table becomes _one_
   opaque block: the original page keeps showing it, no cell is sent to the model,
   and its grid no longer constrains anything. Rows inside the table's vertical
   extent are claimed even when they carry no gap, because a cell's text wraps on
   its own lines. Nested gutters are now merged into their host (same gutter, a
   deeper right edge) instead of dropped, which is what had left the reference
   rows on page 96 outside every corridor's y range.

Evidence (real Zotero 10.0.6, development profile, Windows x64, page 96):

- `tables: x 39-547 y 86-209 (6 columns, 14 rows)`, 12 blocks (was 89), 11 requests
  (was 88), `done=11/11 failed=0`. The exported canvas shows the table exactly as
  printed, its caption and footnote translated, and both body columns inside their
  columns with their first lines indented - see `docs/verification/phase-3-page96.png`.
- Block counts against the previous round: cover page 1 25 to 25, page 87 23 to
  20, table page 67 to 12, bibliography 108 to 109; the single-column paper is
  unchanged (16/13/7); the biology pages are unchanged (14/6/47/57).

## 6. How the established projects handle tables (survey, Oct 2026)

The table fix above is deliberate rather than improvised: the leading
layout-preserving PDF translators all protect tables by default.

| Project                                                     | Layout / table handling                                                                                                                                                                                                                                                                                                                              | Relevance here                                                                                                         |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **PDFMathTranslate** (~37k stars)                           | Regions come from an ONNX layout model (DocLayout-YOLO). `pdf2zh/high_level.py` masks the classes `abandon`, `figure`, `table`, `isolate_formula`, `formula_caption` out of the translation mask, so those areas keep their original pixels. Its new `--ultrafast` mode drops the model and derives layout heuristically from native text positions. | Same strategy as this round, with a model instead of gutter counting. Confirms "table = keep verbatim" as the default. |
| **BabelDOC** (~9.7k stars, PDFMathTranslate's newer engine) | Parses paragraph/figure/table areas; `--figure-table-protection-threshold` protects lines inside figure/table areas, and `--translate-table-text` is **experimental, default false**. Its README still lists "Add table support" as a TODO.                                                                                                          | Table _translation_ is considered unsolved by the most closely related project; protection is the shipped behaviour.   |
| **marker** (VikParuchuri)                                   | Layout and table recognition run through the surya VLM; tables are reconstructed from the PDF text layer into structured markup, with low-confidence reconstructions falling back to the VLM. It can also run in a table-only mode (`TableConverter`).                                                                                               | The level-2 route: recognise structure, translate cells, re-typeset. Needs a model.                                    |
| **MinerU** (opendatalab)                                    | Layout + formula + table recognition; output is markdown/JSON with a stable locator per block (`page:{no}/block:{no}`).                                                                                                                                                                                                                              | Same level-2 route, plus the block-locator idea for caching and reporting.                                             |
| **Docling** (IBM)                                           | Page layout, reading order and table structure (TableFormer); tables are emitted as markdown/HTML.                                                                                                                                                                                                                                                   | Same level-2 route.                                                                                                    |
| **zotero-pdf-translate** (windingwind)                      | Zotero's selection/metadata translator: results appear in a pop-up or the item pane. It does not re-typeset a translated page.                                                                                                                                                                                                                       | Confirms the workspace's niche; nothing to borrow for tables.                                                          |

Proposed next steps for tables, in order of cost:

1. **Done (this round): keep the table verbatim.** Structure, formulas and
   numbering are all preserved for free, and the request count drops by ~8x on a
   table page.
2. **Cheap addition: export.** The table's text is already stored on the block.
   Markdown/CSV export, or a "copy table" action, would give the reader the
   content without touching the page.
3. **Level 2: translate the table in place.** The geometry needed is already
   computed for every table: the column edges are the corridors that detected it
   and the row edges are the rows it claimed. So each cell has a rectangle, and
   the existing "stretch the translation into its rectangle" machinery can draw
   the Chinese there. Risks to handle: cells whose Chinese does not fit, merged
   cells (a grid assumption breaks), and header rows that must stay aligned.
   An ML table-structure model (TableFormer, surya, structeqtable) is the
   alternative, at the cost of shipping a model inside the plugin.

Recommendation: ship 1 and 2, and treat 3 as an opt-in experiment (like
BabelDOC's `--translate-table-text`), because a table that renders wrong is worse
than a table left in English.

## 5. Not verified

1. Streaming output - deliberately out of scope for the first version.
2. Cancellation and retry behaviour under real rate limiting (the account was
   not throttled during testing); the code paths are unit-testable in stage 7.
3. The settings UI for the API key (stage 6). During this verification the key
   was placed in the development profile's preferences, and it was **deleted
   afterwards**; production builds never contain it. The development profile
   holds no key and no `debug.*` preference at hand-off.
4. macOS / Linux.
5. Whether a translated table cell stays inside its cell (see the limitation
   above), and how the article-info column's stretched leading reads on a page
   other than this cover. Both are cosmetic; the text itself lands in the right
   box.

## 7. Follow-up: scrolling, paragraph segmentation, bad answers, sources (0.8.6)

Four issues were reported from a session that mixed the two-column paper with a
free translation source.

| #   | Symptom                                                                                                                               | Cause                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| 26  | With sync scrolling on, the page shivered up and down and kept scrolling by itself, and it was never as smooth as scrolling one pane. | `scrollTop = x` fires its scroll event _after_ the handler returns, so the `syncing` flag was already clear when the mirrored event arrived: each pane treated the other's write as user input and they traded positions. The translated canvas also grows while it is redrawn, so a fixed pixel offset meant the page slid whenever a block was translated. |
| 27  | Paragraphs after a subheading broke, but other paragraphs stayed continuous.                                                          | The only break rule was "extra leading or a new type size". A page's prose is set justified with a uniform leading, so the whole column merged into one block.                                                                                                                                                                                               |
| 28  | A free source's error text was drawn on the page as the Chinese translation, repeated once per chunk.                                 | Free endpoints answer their error message with a **200** status and nothing looked at what the text said (the page later carried `AUTO' IS AN INVALID SOURCE LANGUAGE. EXAMPLE: LANGPAIR=EN                                                                                                                                                                  | IT ...` once per chunk). |
| 29  | No way to tell which translation sources work, and the catalogue is short.                                                            | The provider list is small and "available" only meant "the probe request returned something", which an error sentence also does.                                                                                                                                                                                                                             |

Fixes:

1. **Sync scrolling without a feedback loop.** Each pane remembers the offset the
   plugin last wrote to it; a scroll event matching that value is its own echo and
   is ignored (`setScrollTop`/`isOwnScroll` in `src/ui/workspace-view.ts`).
   Sub-pixel writes are dropped, turning sync on mirrors immediately, and both
   panes keep their _relative_ position across a re-render (`restoreScrollRatio`)
   so a running translation no longer drags the page.
2. **Paragraph segmentation uses the two marks a printed page makes**: the
   previous line stops short of the right margin (only when the text is
   justified - `isJustified` keeps captions and reference lists out of it) and it
   ends a sentence, or this line starts further right than the column edge.
   Page 96 went from 12 to 23 blocks, page 87 from 20 to 24, the single-column
   paper from 7 to 12 on its dense page.
3. **Every answer is validated** (`src/adapters/response-validation.ts`): known
   error sentences and markup (only when the source does not contain the phrase,
   so a paper about API errors cannot flag itself), the same sentence repeated
   three times or more, a response six times the source's length, and - for
   prose only - an answer with no CJK characters when Chinese was asked for. An
   identical answer is accepted from an LLM (reference entries are returned
   unchanged on purpose) and rejected from a machine-translation service. The
   error code is `invalid_response`, so the automatic pool drops that source
   after three failures and the settings probe reports it as unavailable.
4. **A new source, and probes that tell the truth.** `Lingva` (free, key-less,
   documented API, endpoint configurable) joins the catalogue and the automatic
   order, and the probe now inherits the validation, so "test all sources"
   reports a source that answers with error text as unavailable.

Evidence (real Zotero 10.0.6, development profile, Windows x64):

- `VERIFY sync scroll: mirrored=true stable=true source=144.0->144.0
target=145.0->145.0` - scrolling the original pane moved the other one and
  neither moved again over the next 600 ms. The check itself is part of the
  development harness (`debug.testSyncScroll`), so the jitter cannot come back
  unnoticed.
- Page 96: 23 blocks, `done=22/22 failed=0`, `pageStatus=done`; the exported
  canvas shows indented paragraphs, the table untouched, and the reference list
  left in English as designed - see `docs/verification/phase-3-page96.png`.
- `scripts/check-response-validation.mjs`: 10/10 cases behave as expected,
  including the exact error text the user saw and the reference-entry false
  positive that the first version of the check produced.

Known limitations added by this round:

1. Paragraph detection needs the page to mark paragraphs at all. A justified
   column whose paragraphs are neither indented nor separated by a short last
   line is genuinely indistinguishable from one long paragraph in the text
   layer; such a column is translated as one block.
2. The validator deliberately does not guess at quality: a reply that is
   grammatical nonsense is still accepted. It only rejects answers that are
   recognisably not translations.
3. Sources that need an account (Baidu, Tencent, Youdao, Caiyun, DeepL API) are
   not implemented yet: each needs credential fields plus request signing
   (MD5/SHA-256), which is a settings-pane job of its own.
