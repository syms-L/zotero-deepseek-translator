import { assert } from "chai";
import type { PageRecord, SegmentRecord } from "../src/core/types";
import {
  hasVisibleTranslation,
  renderTranslatedPage,
  sampleBlockBackground,
} from "../src/ui/translated-page";
import { XHTML_NS } from "../src/utils/dom";

describe("translated page source protection", function () {
  it("maps source paper and text to the native Reader theme", function () {
    const doc = Zotero.getMainWindow().document;
    const sourceCanvas = doc.createElementNS(
      XHTML_NS,
      "canvas",
    ) as HTMLCanvasElement;
    sourceCanvas.width = 100;
    sourceCanvas.height = 100;
    const sourceContext = sourceCanvas.getContext("2d")!;
    sourceContext.fillStyle = "#ffffff";
    sourceContext.fillRect(0, 0, 100, 100);
    sourceContext.fillStyle = "#000000";
    sourceContext.fillRect(20, 20, 20, 20);
    const canvas = doc.createElementNS(XHTML_NS, "canvas") as HTMLCanvasElement;
    const page: PageRecord = {
      attachmentID: 0,
      pageIndex: 0,
      width: 100,
      height: 100,
      images: [],
      imageCount: 0,
      displayLabel: null,
      text: "",
      textHash: "",
      segments: [],
      status: "done",
      doneCount: 0,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    };

    renderTranslatedPage({
      page,
      sourceCanvas,
      canvas,
      scale: 1,
      devicePixelRatio: 1,
      readerTheme: {
        background: "#2E3440",
        foreground: "#D8DEE9",
      },
    });

    const context = canvas.getContext("2d")!;
    assert.deepEqual(
      Array.from(context.getImageData(2, 2, 1, 1).data),
      [46, 52, 64, 255],
    );
    assert.deepEqual(
      Array.from(context.getImageData(25, 25, 1, 1).data),
      [216, 222, 233, 255],
    );
  });

  it("renders the translated page background for dark mode", function () {
    const doc = Zotero.getMainWindow().document;
    const canvas = doc.createElementNS(XHTML_NS, "canvas") as HTMLCanvasElement;
    const page: PageRecord = {
      attachmentID: 0,
      pageIndex: 0,
      width: 100,
      height: 100,
      images: [],
      imageCount: 0,
      displayLabel: null,
      text: "",
      textHash: "",
      segments: [],
      status: "done",
      doneCount: 0,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    };

    renderTranslatedPage({
      page,
      sourceCanvas: null,
      canvas,
      scale: 1,
      devicePixelRatio: 1,
      readerTheme: {
        background: "#2E3440",
        foreground: "#D8DEE9",
      },
    });

    const pixel = canvas.getContext("2d")!.getImageData(2, 2, 1, 1).data;
    assert.deepEqual(Array.from(pixel), [46, 52, 64, 255]);
  });

  it("restores formula pixels after an overlapping paragraph is erased", function () {
    const doc = Zotero.getMainWindow().document;
    const sourceCanvas = doc.createElementNS(
      XHTML_NS,
      "canvas",
    ) as HTMLCanvasElement;
    sourceCanvas.width = 200;
    sourceCanvas.height = 200;
    const sourceContext = sourceCanvas.getContext("2d")!;
    sourceContext.fillStyle = "#ffffff";
    sourceContext.fillRect(0, 0, 200, 200);
    sourceContext.fillStyle = "rgb(255, 0, 0)";
    sourceContext.fillRect(50, 50, 100, 20);

    const canvas = doc.createElementNS(XHTML_NS, "canvas") as HTMLCanvasElement;
    const paragraph = segment("paragraph", "paragraph", {
      x: 10,
      y: 40,
      width: 180,
      height: 30,
    });
    const formula = segment("formula", "formula", {
      x: 50,
      y: 50,
      width: 100,
      height: 20,
    });
    const page: PageRecord = {
      attachmentID: 0,
      pageIndex: 0,
      width: 200,
      height: 200,
      images: [],
      imageCount: 0,
      displayLabel: null,
      text: "",
      textHash: "",
      segments: [paragraph, formula],
      status: "done",
      doneCount: 1,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    };

    renderTranslatedPage({
      page,
      sourceCanvas,
      canvas,
      scale: 1,
      devicePixelRatio: 1,
    });

    const pixel = canvas.getContext("2d")!.getImageData(75, 60, 1, 1).data;
    assert.deepEqual(Array.from(pixel), [255, 0, 0, 255]);
  });

  it("erases original paragraph boxes with the dark Reader background color", function () {
    const doc = Zotero.getMainWindow().document;
    const canvas = doc.createElementNS(XHTML_NS, "canvas") as HTMLCanvasElement;
    const shifted = segment("shifted", "paragraph", {
      x: 10,
      y: 20,
      width: 80,
      height: 20,
    });
    shifted.richTextMode = true;
    const page: PageRecord = {
      attachmentID: 0,
      pageIndex: 0,
      width: 120,
      height: 120,
      images: [],
      imageCount: 0,
      displayLabel: null,
      text: "",
      textHash: "",
      segments: [shifted],
      status: "done",
      doneCount: 1,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    };

    renderTranslatedPage({
      page,
      sourceCanvas: null,
      canvas,
      scale: 1,
      devicePixelRatio: 1,
      readerTheme: {
        background: "#2E3440",
        foreground: "#D8DEE9",
      },
    });

    const pixel = canvas.getContext("2d")!.getImageData(25, 25, 1, 1).data;
    assert.deepEqual(Array.from(pixel), [46, 52, 64, 255]);
  });

  it("samples shaded abstract box color instead of stamping white patches", function () {
    const doc = Zotero.getMainWindow().document;
    const sourceCanvas = doc.createElementNS(
      XHTML_NS,
      "canvas",
    ) as HTMLCanvasElement;
    sourceCanvas.width = 200;
    sourceCanvas.height = 100;
    const ctx = sourceCanvas.getContext("2d")!;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 200, 100);
    // Shaded gray abstract box with a thin dark text stroke inside.
    ctx.fillStyle = "#ececec";
    ctx.fillRect(40, 10, 140, 80);
    ctx.fillStyle = "#111111";
    ctx.fillRect(50, 40, 100, 4);

    const sampled = sampleBlockBackground(
      sourceCanvas,
      { width: 200, height: 100 },
      { x: 45, y: 15, width: 130, height: 70 },
      { background: "#FFFFFF", foreground: "#000000" },
      1,
    );

    assert.equal(sampled.toLowerCase(), "#ececec");
  });

  it("keeps original author typography when translation only drops spaces", function () {
    const author = segment("author", "paragraph", {
      x: 10,
      y: 10,
      width: 120,
      height: 14,
    });
    author.sourceText = "Jolle W. Jolles 1,2,3";
    author.targetText = "Jolle W. Jolles1,2,3";

    assert.isFalse(hasVisibleTranslation(author));
  });
});

function segment(
  id: string,
  kind: SegmentRecord["kind"],
  rect: SegmentRecord["rect"],
): SegmentRecord {
  const translated = kind === "paragraph";
  return {
    segmentID: id,
    attachmentID: 0,
    pageIndex: 0,
    ordinal: kind === "paragraph" ? 0 : 1,
    kind,
    rect,
    fontSize: 12,
    indent: 0,
    column: 0,
    sourceText: translated ? "source paragraph" : "E(X)",
    sourceHash: "",
    targetText: translated ? "译文" : null,
    renderText: translated ? "译文" : null,
    status: translated ? "done" : "pending",
    attempts: translated ? 1 : 0,
    errorCode: null,
    createdAt: 0,
    updatedAt: 0,
  };
}
