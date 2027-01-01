import { PDFDocument, rgb, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import {
  stripTranslatedTextFromPageStream,
  type PdfBox,
} from "./pdf-content-stream";
import { stripLatexMarkup } from "./text-segmenter";
import type { PageRecord, SegmentRecord } from "./types";
import {
  collectFixedLayoutRegions,
  findLeadInBoundary,
  finalizeBlockTop,
  hasVisibleTranslation,
  blockTypography,
  proposeBlockTop,
  type PlacedBlockBox,
} from "../ui/translated-page";

export type PdfExportMode = "mono" | "dual";

export interface PdfExportOptions {
  /** Raw bytes of the original PDF file. */
  sourcePdfBytes: Uint8Array;
  /** Extracted & translated page records (0-based pageIndex). */
  pages: readonly PageRecord[];
  /** TrueType/OpenType CJK font bytes (e.g. Deng.ttf / simhei.ttf). */
  fontBytes: Uint8Array;
  /** Optional bold CJK font bytes (e.g. Dengb.ttf). */
  boldFontBytes?: Uint8Array;
  /** "mono" = translated vector PDF; "dual" = side-by-side original + translated. */
  mode: PdfExportMode;
  /** Optional progress callback (completedPages, totalPages). */
  onProgress?: (completed: number, total: number) => void;
}

export interface PdfExportResult {
  bytes: Uint8Array;
  exportedPages: number;
  translatedBlocks: number;
  mode: PdfExportMode;
}

const MIN_FONT_SCALE = 0.85;
const MIN_SHORT_FONT_SCALE = 0.72;
const MIN_LEADING = 1.34;
const MAX_LEADING = 1.56;
const ERASE_PAD = 0.8;

const UNICODE_ASCII_FALLBACKS: Record<string, string> = {
  "\u2212": "-",
  "\u2013": "-",
  "\u2014": "--",
  "\u00d7": "x",
  "\u00f7": "/",
  "\u00b1": "+/-",
  "\u2264": "<=",
  "\u2265": ">=",
  "\u2260": "!=",
  "\u2248": "~=",
  "\u2192": "->",
  "\u2190": "<-",
  "\u2194": "<->",
  "\u21d2": "=>",
  "\u221e": "inf",
  "\u2022": "·",
  "\u00a0": " ",
  "\u2009": " ",
  "\u200a": " ",
  "\u202f": " ",
  "\u200b": "",
  "\ufeff": "",
};

/**
 * Strips inline/display `$...$` / `$$...$$` wrappers and LaTeX markup so
 * exported native PDF text reads cleanly without raw TeX delimiters.
 */
function normalizeExportText(raw: string): string {
  const withoutDollar = raw
    .replace(/\$\$([\s\S]*?)\$\$/g, "$1")
    .replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$/g, "$1")
    .replace(/\\\$/g, "$")
    // Convert superscript citation markers `[^42]` -> `^{42}` for vector superscript rendering.
    .replace(/\[\^([\d,\-\u2013\u2014\s]+)\]/g, "^{$1}");

  let text = withoutDollar
    .replace(/\\\{/g, "{")
    .replace(/\\\}/g, "}")
    .replace(/\\(?:ldots|cdots|dots|vdots|ddots)\b/g, "...")
    .replace(/\\(?:quad|qquad)\b/g, " ")
    .replace(/\\[,;:!\s]/g, " ")
    .replace(/\\left(?=[([|.{])/g, "")
    .replace(/\\right(?=[)\]|.}])/g, "");

  // Iteratively unwrap nested LaTeX formatting/accent commands and simple fractions.
  for (let pass = 0; pass < 4; pass++) {
    const prev = text;
    text = text
      .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "($1)/($2)")
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, "√($1)")
      .replace(
        /\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|mbox|operatorname\*?|textrm|textit|textbf|boldsymbol|bm|mathcal|mathbb|mathfrak|mathscr|bar|overline|underline|hat|widehat|tilde|widetilde|vec|dot|ddot|check|acute|grave|breve)\s*\{([^{}]*)\}/g,
        "$1",
      );
    if (text === prev) {
      break;
    }
  }

  return text
    .replace(/\\([A-Za-z]+)/g, (match, name) => stripLatexMarkup(match) || name)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

interface PdfScriptRun {
  text: string;
  script: "normal" | "sub" | "sup";
}

function parseScriptRuns(text: string): PdfScriptRun[] {
  const runs: PdfScriptRun[] = [];
  const pattern = /([_^])\s*(?:\{([^{}]+)\}|([A-Za-z0-9α-ωΑ-Ω,+-]))/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > cursor) {
      runs.push({ text: text.slice(cursor, match.index), script: "normal" });
    }
    const content = (match[2] ?? match[3] ?? "").replace(/[_^]/g, "");
    if (content) {
      runs.push({
        text: content,
        script: match[1] === "^" ? "sup" : "sub",
      });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    runs.push({ text: text.slice(cursor), script: "normal" });
  }
  return runs.length ? runs : [{ text, script: "normal" }];
}

/**
 * Ensures every character in `text` can be encoded by `font`, substituting
 * readable ASCII fallbacks for exotic math/symbol code points so `pdf-lib`
 * never throws on an unencodable glyph.
 */
function makeFontSanitizer(font: PDFFont): (text: string) => string {
  const canEncode = new Map<string, boolean>();
  const check = (ch: string): boolean => {
    const cached = canEncode.get(ch);
    if (cached !== undefined) {
      return cached;
    }
    try {
      font.encodeText(ch);
      canEncode.set(ch, true);
      return true;
    } catch {
      canEncode.set(ch, false);
      return false;
    }
  };
  return (text: string): string => {
    let out = "";
    for (const ch of text) {
      if (check(ch)) {
        out += ch;
        continue;
      }
      const fb = UNICODE_ASCII_FALLBACKS[ch];
      if (fb !== undefined) {
        for (const fch of fb) {
          if (check(fch)) {
            out += fch;
          }
        }
      }
    }
    return out;
  };
}

function isCjkOrBreakable(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x3000 && cp <= 0x30ff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

/** Tokenizes mixed CJK + Latin text for natural line wrapping. */
function tokenizeForWrap(text: string): string[] {
  const tokens: string[] = [];
  let buf = "";
  for (const ch of text) {
    if (ch === " ") {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      tokens.push(" ");
    } else if (isCjkOrBreakable(ch)) {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      tokens.push(ch);
    } else {
      buf += ch;
    }
  }
  if (buf) {
    tokens.push(buf);
  }
  return tokens;
}

function wrapTextForPdf(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number,
  firstLineIndent: number,
): string[] {
  const tokens = tokenizeForWrap(text);
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;

  const limitForLine = (lineIdx: number): number =>
    Math.max(12, maxWidth - (lineIdx === 0 ? firstLineIndent : 0));

  for (const token of tokens) {
    if (token === " " && !current) {
      continue;
    }
    const tokenWidth = font.widthOfTextAtSize(token, fontSize);
    const limit = limitForLine(lines.length);
    if (current && currentWidth + tokenWidth > limit) {
      lines.push(current.trimEnd());
      if (token === " ") {
        current = "";
        currentWidth = 0;
      } else {
        current = token;
        currentWidth = tokenWidth;
      }
      continue;
    }
    // Break overly long unbroken Latin/URL tokens by character.
    if (!current && tokenWidth > limit && token.length > 1) {
      let chunk = "";
      let chunkW = 0;
      for (const ch of token) {
        const cw = font.widthOfTextAtSize(ch, fontSize);
        if (chunk && chunkW + cw > limit) {
          lines.push(chunk);
          chunk = ch;
          chunkW = cw;
        } else {
          chunk += ch;
          chunkW += cw;
        }
      }
      current = chunk;
      currentWidth = chunkW;
      continue;
    }
    current += token;
    currentWidth += tokenWidth;
  }
  if (current.trim()) {
    lines.push(current.trimEnd());
  }
  return lines.length ? lines : [""];
}

/**
 * Exports a native-vector translated PDF using `pdf-lib`.
 *
 * All untouched elements (display equations, vector plots, tables, chemical
 * structures, rules, headers/footers) remain 100% original PDF vector objects.
 * Translated prose blocks erase only their source rectangles and draw embedded
 * subsetted CJK vector glyphs in place.
 */
function toLocalUint8Array(data: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(data.length);
  out.set(data);
  return out;
}

export async function exportTranslatedPdf(
  options: PdfExportOptions,
): Promise<PdfExportResult> {
  const { pages, mode, onProgress } = options;
  // Always materialize into local-compartment Uint8Array instances so pdf-lib's
  // `instanceof Uint8Array` checks succeed in Zotero's multi-compartment sandbox.
  const sourcePdfBytes = toLocalUint8Array(options.sourcePdfBytes);
  const fontBytes = toLocalUint8Array(options.fontBytes);
  const boldFontBytes = options.boldFontBytes
    ? toLocalUint8Array(options.boldFontBytes)
    : undefined;

  const translatedDoc = await PDFDocument.load(sourcePdfBytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  translatedDoc.registerFontkit(fontkit);

  const regularFont = await translatedDoc.embedFont(fontBytes, {
    subset: true,
  });
  const boldFont = boldFontBytes
    ? await translatedDoc.embedFont(boldFontBytes, { subset: true })
    : regularFont;
  const sanitizeRegular = makeFontSanitizer(regularFont);
  const sanitizeBold = makeFontSanitizer(boldFont);

  const pageMap = new Map<number, PageRecord>();
  for (const p of pages) {
    pageMap.set(p.pageIndex, p);
  }

  const pdfPages = translatedDoc.getPages();
  let translatedBlocks = 0;

  for (let i = 0; i < pdfPages.length; i++) {
    const pageRec = pageMap.get(i);
    if (pageRec) {
      const pdfPage = pdfPages[i];
      const crop = pdfPage.getCropBox();
      const pageW = pageRec.width > 0 ? pageRec.width : crop.width;
      const pageH = pageRec.height > 0 ? pageRec.height : crop.height;
      const scaleX = crop.width / Math.max(1, pageW);
      const scaleY = crop.height / Math.max(1, pageH);

      const fixedRegions = collectFixedLayoutRegions(pageRec);
      const placed: PlacedBlockBox[] = [];

      const drawJobs: Array<{
        segment: SegmentRecord;
        lines: string[];
        font: PDFFont;
        fontSize: number;
        lineHeight: number;
        left: number;
        top: number;
        indent: number;
        eraseRect: { x: number; y: number; width: number; height: number };
      }> = [];

      for (const [index, segment] of pageRec.segments.entries()) {
        if (!hasVisibleTranslation(segment)) {
          continue;
        }
        const rawText = segment.renderText ?? segment.targetText ?? "";
        const font = segment.bold ? boldFont : regularFont;
        const sanitize = segment.bold ? sanitizeBold : sanitizeRegular;
        const cleanText = sanitize(normalizeExportText(rawText));
        if (!cleanText) {
          continue;
        }

        const left = segment.rect.x;
        const top0 = segment.rect.y;
        const width = Math.max(24, segment.rect.width);
        const right = left + width;
        const boxHeight = Math.max(8, segment.rect.height);
        const baseFont = Math.max(6, segment.fontSize);
        const proposedTop = proposeBlockTop(left, right, top0, placed);
        const { leading, heightBudget } = blockTypography(
          pageRec,
          index,
          proposedTop,
          fixedRegions,
          1,
        );
        const layoutHeight = Math.max(
          8,
          Math.min(boxHeight, heightBudget ?? Infinity),
        );
        const minLeading = Math.min(leading, MIN_LEADING);
        const indent = Math.min(width * 0.25, Math.max(0, segment.indent || 0));

        const minScale =
          heightBudget !== undefined && boxHeight <= baseFont * 1.8
            ? MIN_SHORT_FONT_SCALE
            : MIN_FONT_SCALE;
        let fontSize = baseFont;
        let lines = wrapTextForPdf(cleanText, font, fontSize, width, indent);
        while (
          lines.length * fontSize * minLeading > layoutHeight &&
          fontSize > baseFont * minScale
        ) {
          const next = Math.max(baseFont * minScale, fontSize * 0.93);
          if (next >= fontSize - 0.05) {
            break;
          }
          fontSize = next;
          lines = wrapTextForPdf(cleanText, font, fontSize, width, indent);
        }

        const fillingLeading = layoutHeight / Math.max(1, lines.length);
        const lineHeight = Math.min(
          Math.max(fillingLeading, fontSize * minLeading),
          fontSize * (lines.length === 1 ? leading : MAX_LEADING),
        );
        const blockHeight = lines.length * lineHeight;
        const top = finalizeBlockTop(
          proposedTop,
          blockHeight,
          segment,
          fixedRegions,
          placed,
          1,
        );

        placed.push({
          left,
          right,
          top,
          bottom: top + blockHeight,
          sourceTop: top0,
          sourceBottom: top0 + boxHeight,
        });

        drawJobs.push({
          segment,
          lines,
          font,
          fontSize,
          lineHeight,
          left,
          top,
          indent,
          eraseRect: {
            x: segment.rect.x,
            y: segment.rect.y,
            width: segment.rect.width,
            height: segment.rect.height,
          },
        });
      }

      // Pass 1: strip translated English text directly from the PDF content
      // stream so shaded abstract boxes, colored sidebars, borders, and vector
      // backgrounds stay 100% intact. Fall back to a white cover rectangle only
      // for blocks whose text lives inside nested Form XObjects.
      const eraseBoxes: PdfBox[] = drawJobs.map((job) => {
        const x0 = crop.x + job.eraseRect.x * scaleX;
        const y0 =
          crop.y +
          crop.height -
          (job.eraseRect.y + job.eraseRect.height) * scaleY;
        return {
          x0,
          y0,
          x1: x0 + job.eraseRect.width * scaleX,
          y1: y0 + job.eraseRect.height * scaleY,
        };
      });
      const protectedBoxes: PdfBox[] = fixedRegions.map((r) => {
        const x0 = crop.x + r.x * scaleX;
        const y0 = crop.y + crop.height - (r.y + r.height) * scaleY;
        return {
          x0,
          y0,
          x1: x0 + r.width * scaleX,
          y1: y0 + r.height * scaleY,
        };
      });
      const streamStripped = stripTranslatedTextFromPageStream(
        translatedDoc,
        pdfPage,
        eraseBoxes,
        protectedBoxes,
      );

      for (let jobIdx = 0; jobIdx < drawJobs.length; jobIdx++) {
        if (streamStripped.has(jobIdx)) {
          continue;
        }
        const job = drawJobs[jobIdx];
        const ex = crop.x + job.eraseRect.x * scaleX - ERASE_PAD;
        const ey =
          crop.y +
          crop.height -
          (job.eraseRect.y + job.eraseRect.height) * scaleY -
          ERASE_PAD;
        pdfPage.drawRectangle({
          x: ex,
          y: ey,
          width: job.eraseRect.width * scaleX + ERASE_PAD * 2,
          height: job.eraseRect.height * scaleY + ERASE_PAD * 2,
          color: rgb(1, 1, 1),
          borderWidth: 0,
        });
      }

      // Pass 2: draw vector CJK text in exact PDF coordinates (with true
      // raised/lowered sub/superscripts and run-in bold lead-ins).
      const inkColor = rgb(0.11, 0.125, 0.15);
      for (const job of drawJobs) {
        const scaledFs = job.fontSize * scaleY;
        let boldCharsRemaining =
          job.segment.leadInBold && !job.segment.bold
            ? findLeadInBoundary(job.lines.join(""))
            : 0;
        for (let lineIdx = 0; lineIdx < job.lines.length; lineIdx++) {
          const lineText = job.lines[lineIdx];
          if (!lineText) {
            continue;
          }
          const xOffset = lineIdx === 0 ? job.indent : 0;
          const pdfX = crop.x + (job.left + xOffset) * scaleX;
          // Baseline sits ~0.82em below line top in y-down page coordinates.
          const lineBaselineYDown =
            job.top + lineIdx * job.lineHeight + job.fontSize * 0.85;
          const pdfY = crop.y + crop.height - lineBaselineYDown * scaleY;
          const runs = parseScriptRuns(lineText);
          let curX = pdfX;
          for (const run of runs) {
            if (!run.text) {
              continue;
            }
            const isScript = run.script !== "normal";
            const runSize = isScript ? scaledFs * 0.68 : scaledFs;
            const yShift =
              run.script === "sup"
                ? scaledFs * 0.34
                : run.script === "sub"
                  ? -scaledFs * 0.2
                  : 0;
            const useBold = !isScript && boldCharsRemaining > 0;
            if (useBold && run.text.length > boldCharsRemaining) {
              const head = run.text.slice(0, boldCharsRemaining);
              const tail = run.text.slice(boldCharsRemaining);
              pdfPage.drawText(head, {
                x: curX,
                y: pdfY + yShift,
                size: runSize,
                font: boldFont,
                color: inkColor,
              });
              curX += boldFont.widthOfTextAtSize(head, runSize);
              pdfPage.drawText(tail, {
                x: curX,
                y: pdfY + yShift,
                size: runSize,
                font: job.font,
                color: inkColor,
              });
              curX += job.font.widthOfTextAtSize(tail, runSize);
              boldCharsRemaining = 0;
            } else {
              const activeFont = useBold ? boldFont : job.font;
              pdfPage.drawText(run.text, {
                x: curX,
                y: pdfY + yShift,
                size: runSize,
                font: activeFont,
                color: inkColor,
              });
              curX += activeFont.widthOfTextAtSize(run.text, runSize);
              if (useBold) {
                boldCharsRemaining = Math.max(
                  0,
                  boldCharsRemaining - run.text.length,
                );
              }
            }
          }
        }
        translatedBlocks++;
      }
    }

    onProgress?.(i + 1, pdfPages.length);
  }

  // Finalize translatedDoc first so @pdf-lib/fontkit flushes and embeds the
  // CJK font subset glyph tables before either returning mono or embedding
  // pages into a side-by-side dual spread.
  const monoBytes = await translatedDoc.save({ useObjectStreams: true });
  if (mode === "mono") {
    return {
      bytes: monoBytes,
      exportedPages: pdfPages.length,
      translatedBlocks,
      mode,
    };
  }

  // Dual mode: build side-by-side 2-up vector spreads (left = untouched
  // original vector page, right = translated vector page).
  const originalDoc = await PDFDocument.load(sourcePdfBytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  const savedTranslatedDoc = await PDFDocument.load(monoBytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  const dualDoc = await PDFDocument.create();
  const origPages = originalDoc.getPages();
  const transPages = savedTranslatedDoc.getPages();
  const total = Math.min(origPages.length, transPages.length);
  // Batch-embed all pages once so pdf-lib shares embedded font subsets and
  // common PDF resources across pages instead of duplicating them per page.
  const origEmbeds = await dualDoc.embedPages(origPages.slice(0, total));
  const transEmbeds = await dualDoc.embedPages(transPages.slice(0, total));

  for (let i = 0; i < total; i++) {
    const origCrop = origPages[i].getCropBox();
    const w = origCrop.width;
    const h = origCrop.height;
    const spread = dualDoc.addPage([w * 2, h]);
    spread.drawPage(origEmbeds[i], { x: 0, y: 0, width: w, height: h });
    spread.drawPage(transEmbeds[i], { x: w, y: 0, width: w, height: h });
    // Subtle center divider rule between original and translated pages.
    spread.drawLine({
      start: { x: w, y: 0 },
      end: { x: w, y: h },
      thickness: 0.5,
      color: rgb(0.85, 0.87, 0.9),
    });
  }

  const bytes = await dualDoc.save({ useObjectStreams: true });
  return {
    bytes,
    exportedPages: total,
    translatedBlocks,
    mode,
  };
}
