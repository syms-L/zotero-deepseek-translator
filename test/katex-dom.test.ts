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
            indent: 12,
            column: 0,
            sourceText: "tensor",
            sourceHash: "",
            targetText: "张量 B",
            renderText: "张量 $B\\in\\mathbb{R}$ 的空间",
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
  });
});
