/**
 * Single source of truth for every data structure that crosses module
 * boundaries. Nothing else may re-declare these shapes.
 *
 * Page indexing rules (requirement: never mix the three kinds of page number):
 *   - `pageIndex`      internal, 0-based, authoritative everywhere in code.
 *   - physical page    1-based, only produced for display via
 *                      `toPhysicalPageNumber()`.
 *   - display label    the string a user sees; may come from the document's own
 *                      printed numbering once the reader-side API is wired up.
 *                      `null` means "no label known", never "page 0".
 */

export type TranslationStatus =
  | "pending"
  | "extracting"
  | "queued"
  | "translating"
  | "done"
  | "partial"
  | "failed"
  | "cancelled";

export type TranslationErrorCode =
  | "config_missing"
  | "provider_unavailable"
  | "auth_failed"
  | "bad_request"
  | "insufficient_balance"
  | "rate_limited"
  | "network"
  | "timeout"
  | "server_error"
  | "empty_response"
  /**
   * The provider answered with something that is not a translation: its own
   * error text, a markup page, or the source text repeated. Free endpoints
   * return these with a 200, so they have to be caught by looking at the text
   * (see adapters/response-validation.ts).
   */
  | "invalid_response"
  | "truncated_response"
  | "cancelled"
  | "not_attachment"
  | "not_pdf"
  | "missing_file"
  | "no_text_layer"
  | "extraction_failed"
  | "unknown";

export interface SerializedError {
  code: TranslationErrorCode;
  /** Already localized, safe to show to the user. */
  message: string;
  /** Optional technical detail (never contains credentials). */
  detail?: string;
}

/** How a document's page text was obtained. */
export type ExtractionStrategy =
  /** `PDFWorker.getFullText()` split on the form-feed page separator. */
  | "page-split"
  /** Page boundaries could not be trusted; the whole text is one page. */
  | "single-page-fallback"
  /** Positioned blocks extracted with pdf.js (used for layout-matched output). */
  | "pdfjs-blocks";

/** A rectangle in PDF page space (points, y growing downwards). */
export interface BlockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An inline formula and the exact source-page region that renders it. */
export interface InlineFormulaRun {
  text: string;
  rect: BlockRect;
  /** Source baseline in PDF points, used to align the patch with translated text. */
  baseline: number;
  /** Compact per-run typography supplied to prompt-driven models. */
  glyphs?: InlineFormulaGlyph[];
  /** Structured formula returned by the model; rendered over the source patch. */
  mathml?: string;
  /** Placeholder index assigned after source-text protection. */
  placeholder?: number;
}

export interface InlineFormulaGlyph {
  text: string;
  font: string;
  size: number;
  x: number;
  y: number;
  width: number;
}

/**
 * What a segment is made of. Formulas and other non-prose blocks are kept
 * verbatim: translating them would corrupt meaning, and a model asked to
 * "translate" an equation tends to invent notation.
 */
export type SegmentKind =
  | "paragraph"
  | "formula"
  | "table"
  /** A reference-list entry: kept in the source language unless configured otherwise. */
  | "reference";

export interface ExtractionReport {
  strategy: ExtractionStrategy;
  /** Page count reported by the PDF worker. */
  totalPages: number;
  /** Pages the worker actually extracted text from. */
  extractedPages: number;
  /** 0-based indexes of pages that produced no text. */
  blankPages: number[];
  /** Repeated first/last lines across pages (running heads/feet). Detected only. */
  repeatedLines: string[];
  warnings: string[];
}

export interface AttachmentDocument {
  attachmentID: number;
  libraryID: number;
  /** Library-stable key. */
  attachmentKey: string;
  /** MD5 of the file, used to detect that the PDF was replaced. */
  attachmentHash: string | null;
  pageCount: number;
  pages: PageRecord[];
  status: TranslationStatus;
  extraction: ExtractionReport;
  createdAt: number;
  updatedAt: number;
}

export interface PageRecord {
  attachmentID: number;
  /** 0-based internal index. Authoritative. */
  pageIndex: number;
  /** Page size in PDF points. */
  width: number;
  height: number;
  /** Rects of the raster images on this page; they are copied, not translated. */
  images: BlockRect[];
  imageCount: number;
  /** User-visible page label, or null when unknown. */
  displayLabel: string | null;
  text: string;
  textHash: string;
  segments: SegmentRecord[];
  status: TranslationStatus;
  doneCount: number;
  error: SerializedError | null;
  createdAt: number;
  updatedAt: number;
}

export interface SegmentRecord {
  /** Stable id: attachment:page:ordinal:fingerprint. */
  segmentID: string;
  attachmentID: number;
  pageIndex: number;
  ordinal: number;
  kind: SegmentKind;
  /** Where the block sits on the page, so the translation can mirror the layout. */
  rect: BlockRect;
  /** Estimated type size in PDF points. */
  fontSize: number;
  /** True when the source block is a standalone bold subheading. */
  bold?: boolean;
  /** True when the paragraph opens with a run-in bold lead-in phrase. */
  leadInBold?: boolean;
  /**
   * First-line indent in PDF points, relative to the block's own left edge.
   *
   * Academic prose starts every paragraph with one; without it the Chinese looks
   * like one continuous wall of text and a reader loses the paragraph boundaries
   * that the original page showed.
   */
  indent: number;
  /** 0 = left column, 1 = right column, -1 = full width. */
  column: number;
  /** Inline formulas whose original glyphs should be reused when drawing. */
  inlineFormulas?: InlineFormulaRun[];
  sourceText: string;
  sourceHash: string;
  targetText: string | null;
  /** Translation with formula placeholders retained, used for exact placement. */
  renderText?: string | null;
  /** True only when an LLM returned the complete formula-aware rich text. */
  richTextMode?: boolean;
  status: TranslationStatus;
  attempts: number;
  errorCode: TranslationErrorCode | null;
  createdAt: number;
  updatedAt: number;
}

/** 0-based internal index -> 1-based physical page number. */
export function toPhysicalPageNumber(pageIndex: number): number {
  return pageIndex + 1;
}

/** The string to show for a page; falls back to the physical page number. */
export function toDisplayPageLabel(page: PageRecord): string {
  return page.displayLabel ?? String(toPhysicalPageNumber(page.pageIndex));
}

/** True while a page still has work to do (used for progress and status). */
export function isPageComplete(page: PageRecord): boolean {
  return page.status === "done";
}
