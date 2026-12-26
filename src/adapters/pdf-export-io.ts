import {
  exportTranslatedPdf,
  type PdfExportMode,
  type PdfExportResult,
} from "../core/pdf-exporter";
import { logger } from "../core/logger";
import type { AttachmentDocument } from "../core/types";

const MODULE = "pdf-export-io";

/**
 * Ordered list of standard OS CJK TrueType/OpenType font candidates.
 *
 * Prefer single-face `.ttf`/`.otf` fonts over `.ttc` collections because
 * `pdf-lib` embeds single-face TrueType outlines with full subsetting cleanly
 * across all platforms.
 */
const REGULAR_FONT_CANDIDATES: readonly string[] = [
  // Windows
  "C:\\Windows\\Fonts\\Deng.ttf",
  "C:\\Windows\\Fonts\\simhei.ttf",
  "C:\\Windows\\Fonts\\NotoSansSC-VF.ttf",
  "C:\\Windows\\Fonts\\STXIHEI.TTF",
  "C:\\Windows\\Fonts\\simkai.ttf",
  "C:\\Windows\\Fonts\\simfang.ttf",
  // macOS
  "/Library/Fonts/Arial Unicode.ttf",
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/System/Library/Fonts/Supplemental/Songti.ttc",
  "/System/Library/Fonts/PingFang.ttc",
  // Linux
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttf",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf",
  "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
  "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
  "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
];

const BOLD_FONT_CANDIDATES: readonly string[] = [
  "C:\\Windows\\Fonts\\Dengb.ttf",
  "C:\\Windows\\Fonts\\simhei.ttf",
];

let cachedFonts: { regular: Uint8Array; bold?: Uint8Array } | null = null;

function copyToLocalUint8Array(data: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(data.length);
  out.set(data);
  return out;
}

async function loadSystemCjkFonts(): Promise<{
  regular: Uint8Array;
  bold?: Uint8Array;
}> {
  if (cachedFonts) {
    return cachedFonts;
  }
  let regular: Uint8Array | null = null;
  for (const candidate of REGULAR_FONT_CANDIDATES) {
    try {
      if (await IOUtils.exists(candidate)) {
        regular = copyToLocalUint8Array(await IOUtils.read(candidate));
        logger.info(MODULE, `using CJK export font: ${candidate}`);
        break;
      }
    } catch {
      // Try next system font candidate.
    }
  }
  if (!regular) {
    throw new Error(
      "未找到可用的系统中文字体（如 Deng.ttf / simhei.ttf / NotoSansCJK），无法导出中文 PDF。",
    );
  }
  let bold: Uint8Array | undefined;
  for (const candidate of BOLD_FONT_CANDIDATES) {
    try {
      if (await IOUtils.exists(candidate)) {
        bold = copyToLocalUint8Array(await IOUtils.read(candidate));
        break;
      }
    } catch {
      // Bold font is optional.
    }
  }
  cachedFonts = { regular, bold };
  return cachedFonts;
}

/**
 * Prompts the user for a destination `.pdf` path and writes a native-vector
 * translated PDF (mono or side-by-side dual).
 */
export async function exportDocumentToPdfFile(
  win: Window,
  attachmentID: number,
  document: AttachmentDocument,
  mode: PdfExportMode,
  onProgress?: (completed: number, total: number) => void,
): Promise<{ path: string; result: PdfExportResult } | null> {
  const attachment = Zotero.Items.get(attachmentID);
  if (!attachment) {
    throw new Error(`No attachment with id ${attachmentID}`);
  }
  const sourcePath = await attachment.getFilePathAsync();
  if (!sourcePath) {
    throw new Error("原 PDF 文件不可用，无法导出。");
  }

  const baseName = (
    attachment.attachmentFilename ||
    attachment.getDisplayTitle() ||
    "paper"
  )
    .replace(/\.pdf$/i, "")
    .replace(/[\\/:*?"<>|]/g, "_");
  const suffix = mode === "dual" ? "_双语对照" : "_中文译文";
  const defaultName = `${baseName}${suffix}.pdf`;

  const chromeWin = Zotero.getMainWindow() ?? win;
  const fpParent =
    (chromeWin as unknown as { browsingContext?: unknown }).browsingContext ??
    chromeWin;
  const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
  fp.init(
    fpParent as Parameters<typeof fp.init>[0],
    mode === "dual" ? "导出双语对照矢量 PDF" : "导出纯中文矢量 PDF",
    Ci.nsIFilePicker.modeSave,
  );
  fp.appendFilter("PDF 文档 (*.pdf)", "*.pdf");
  fp.defaultExtension = "pdf";
  fp.defaultString = defaultName;

  const picked = await new Promise<number>((resolve) => {
    fp.open(resolve);
  });
  if (
    picked !== Ci.nsIFilePicker.returnOK &&
    picked !== Ci.nsIFilePicker.returnReplace
  ) {
    return null;
  }

  const destPath = fp.file.path;
  const sourcePdfBytes = copyToLocalUint8Array(await IOUtils.read(sourcePath));
  const fonts = await loadSystemCjkFonts();

  const result = await exportTranslatedPdf({
    sourcePdfBytes,
    pages: document.pages,
    fontBytes: fonts.regular,
    boldFontBytes: fonts.bold,
    mode,
    onProgress,
  });

  await IOUtils.write(destPath, new Uint8Array(result.bytes));
  logger.info(
    MODULE,
    `exported ${mode} vector PDF (${result.exportedPages} pages, ` +
      `${result.translatedBlocks} blocks, ${(result.bytes.length / 1024).toFixed(0)} KB) -> ${destPath}`,
  );
  return { path: destPath, result };
}
