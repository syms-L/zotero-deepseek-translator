import { assert } from "chai";
import {
  appendRichText,
  renderRichTranslationLayer,
} from "../src/ui/workspace-view";
import { XHTML_NS } from "../src/utils/dom";

describe("KaTeX in Zotero DOM", function () {
  let host: HTMLElement;

  beforeEach(function () {
    const doc = Zotero.getMainWindow().document;
    host = doc.createElementNS(XHTML_NS, "div") as HTMLElement;
    doc.documentElement.append(host);
  });

  afterEach(function () {
    host.remove();
  });

  it("renders inline formulas inside an XHTML container", function () {
    const doc = Zotero.getMainWindow().document;
    appendRichText(
      doc,
      host,
      "张量 $B\\in\\mathbb{R}^{H\\times W\\times T}$ 的空间维度",
      0,
    );

    const katex = host.querySelector(".katex");
    assert.isNotNull(katex);
    assert.notInclude(host.textContent ?? "", "$B\\in");
  });

  it("renders a formula with JSON-style double escapes", function () {
    const doc = Zotero.getMainWindow().document;
    appendRichText(
      doc,
      host,
      "张量 $B\\\\in\\\\mathbb{R}^{H\\\\times W\\\\times T}$",
      0,
    );

    assert.isNotNull(host.querySelector(".katex"));
  });

  it("fits a dense bibliography without cascading below the page", function () {
    const doc = Zotero.getMainWindow().document;
    const segments = Array.from({ length: 40 }, (_, i) => ({
      segmentID: String(i),
      attachmentID: 0,
      pageIndex: 0,
      ordinal: i,
      kind: "reference" as const,
      fontSize: 10,
      indent: 0,
      column: 0,
      rect: { x: 20, y: 10 + i * 12, width: 260, height: 11.5 },
      sourceText: "Bibliography item " + i,
      targetText: "参考文献条目 " + i,
      renderText: "参考文献条目 " + i,
      richTextMode: true,
      sourceHash: "",
      status: "done" as const,
      attempts: 1,
      errorCode: null,
      createdAt: 0,
      updatedAt: 0,
    }));
    const bottom = renderRichTranslationLayer(
      doc,
      host,
      {
        attachmentID: 0,
        pageIndex: 0,
        width: 300,
        height: 500,
        images: [],
        imageCount: 0,
        displayLabel: null,
        text: "",
        textHash: "",
        status: "done",
        doneCount: segments.length,
        error: null,
        createdAt: 0,
        updatedAt: 0,
        segments,
      },
      new Set(),
      1,
    );
    const blocks = Array.from(
      host.querySelectorAll<HTMLElement>(".dsat-ws-rich-block"),
    );
    assert.lengthOf(blocks, 40);
    assert.isAbove(bottom, 470);
    assert.isAtMost(bottom, 500);
    for (let i = 1; i < blocks.length; i++) {
      assert.isAtLeast(
        blocks[i].getBoundingClientRect().top + 0.1,
        blocks[i - 1].getBoundingClientRect().bottom,
      );
    }
  });

  it("places KaTeX inside the translated-page rich layer", function () {
    const doc = Zotero.getMainWindow().document;
    renderRichTranslationLayer(
      doc,
      host,
      {
        attachmentID: 0,
        pageIndex: 0,
        width: 600,
        height: 800,
        images: [],
        imageCount: 0,
        displayLabel: null,
        text: "",
        textHash: "",
        status: "done",
        doneCount: 1,
        error: null,
        createdAt: 0,
        updatedAt: 0,
        segments: [
          {
            segmentID: "formula",
            attachmentID: 0,
            pageIndex: 0,
            ordinal: 0,
            kind: "paragraph",
            rect: { x: 10, y: 10, width: 400, height: 60 },
            fontSize: 12,
            bold: true,
            indent: 12,
            column: 0,
            sourceText: "tensor",
            sourceHash: "",
            targetText: "张量 B",
            renderText: "张量 $B\\in\\mathbb{R}$ 的空间",
            richTextMode: true,
            status: "done",
            attempts: 1,
            errorCode: null,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      },
      new Set(),
      1,
    );

    assert.isNotNull(host.querySelector(".dsat-ws-rich-block .katex"));
    assert.equal(
      (host.querySelector(".dsat-ws-rich-block") as HTMLElement).style
        .textIndent,
      "12px",
    );
    assert.equal(
      (host.querySelector(".dsat-ws-rich-block") as HTMLElement).style
        .fontWeight,
      "700",
    );
  });

  it("keeps reflowed prose below a fixed formula without changing type size", function () {
    const doc = Zotero.getMainWindow().document;
    const segment = {
      attachmentID: 0,
      pageIndex: 0,
      ordinal: 0,
      kind: "paragraph" as const,
      rect: { x: 10, y: 100, width: 400, height: 60 },
      fontSize: 12,
      indent: 0,
      column: 0,
      sourceText: "A short paragraph before an equation.",
      sourceHash: "",
      targetText: "公式前的一小段正文。",
      renderText: "公式前的一小段正文。",
      richTextMode: true,
      status: "done" as const,
      attempts: 1,
      errorCode: null,
      createdAt: 0,
      updatedAt: 0,
    };
    renderRichTranslationLayer(
      doc,
      host,
      {
        attachmentID: 0,
        pageIndex: 0,
        width: 600,
        height: 800,
        images: [],
        imageCount: 0,
        displayLabel: null,
        text: "",
        textHash: "",
        status: "done",
        doneCount: 1,
        error: null,
        createdAt: 0,
        updatedAt: 0,
        segments: [
          {
            ...segment,
            segmentID: "before-formula",
            rect: { x: 10, y: 10, width: 400, height: 60 },
          },
          {
            ...segment,
            segmentID: "formula",
            ordinal: 1,
            kind: "formula",
            rect: { x: 40, y: 78, width: 340, height: 12 },
            sourceText: "E = mc^2",
            targetText: null,
            renderText: null,
          },
          {
            ...segment,
            segmentID: "after-formula",
            ordinal: 2,
          },
        ],
      },
      new Set(),
      1,
    );

    const afterFormula = host.querySelector(
      '[data-segment-id="after-formula"]',
    ) as HTMLElement;
    assert.equal(afterFormula.style.top, "100px");
    assert.equal(afterFormula.style.fontSize, "12px");
    assert.isBelow(afterFormula.getBoundingClientRect().height, 62);
  });

  it("keeps a lead-in above its following formula", function () {
    const doc = Zotero.getMainWindow().document;
    renderRichTranslationLayer(
      doc,
      host,
      {
        attachmentID: 0,
        pageIndex: 0,
        width: 600,
        height: 800,
        images: [],
        imageCount: 0,
        displayLabel: null,
        text: "",
        textHash: "",
        status: "done",
        doneCount: 1,
        error: null,
        createdAt: 0,
        updatedAt: 0,
        segments: [
          {
            segmentID: "lead-in",
            attachmentID: 0,
            pageIndex: 0,
            ordinal: 0,
            kind: "paragraph",
            rect: { x: 10, y: 10, width: 250, height: 10 },
            fontSize: 12,
            indent: 0,
            column: 0,
            sourceText: "support can be written as follow,",
            sourceHash: "",
            targetText: "可写为下式，",
            renderText: "可写为下式，",
            richTextMode: true,
            status: "done",
            attempts: 1,
            errorCode: null,
            createdAt: 0,
            updatedAt: 0,
          },
          {
            segmentID: "following-formula",
            attachmentID: 0,
            pageIndex: 0,
            ordinal: 1,
            kind: "formula",
            rect: { x: 10, y: 23, width: 250, height: 20 },
            fontSize: 12,
            indent: 0,
            column: 0,
            sourceText: "E(S)",
            sourceHash: "",
            targetText: null,
            status: "pending",
            attempts: 0,
            errorCode: null,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      },
      new Set(),
      1,
    );

    const leadIn = host.querySelector(
      '[data-segment-id="lead-in"]',
    ) as HTMLElement;
    assert.equal(leadIn.style.top, "10px");
    assert.isAtMost(leadIn.getBoundingClientRect().height, 13);
  });

  it("preserves currency dollars while rendering Unicode math and macros", function () {
    const doc = Zotero.getMainWindow().document;
    appendRichText(
      doc,
      host,
      "成本从 \\$100 降至 $5 million and $10 million，且满足 $\\bm{x} ∈ ℝ^d, α ≤ β$。",
      0,
    );

    assert.isNotNull(host.querySelector(".katex"));
    assert.include(host.textContent ?? "", "$100");
    assert.include(host.textContent ?? "", "$5 million and $10 million");
  });

  it("falls back cleanly to plain text on malformed KaTeX syntax", function () {
    const doc = Zotero.getMainWindow().document;
    appendRichText(doc, host, "结果满足 $\\frac{a}{b$ 约束。", 0);

    assert.isNull(host.querySelector(".katex"));
    assert.notInclude(host.textContent ?? "", "$\\frac");
    assert.include(host.textContent ?? "", "约束。");
  });
});
