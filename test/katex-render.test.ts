import { assert } from "chai";
import katex from "katex";

describe("KaTeX formula rendering", function () {
  it("renders the rank/sum formula used by the test paper", function () {
    const html = katex.renderToString(
      "\\operatorname{rank}(B_3)=\\sum_j\\left|\\sigma_j(B_3)\\right|_1",
      {
        displayMode: false,
        throwOnError: true,
        trust: false,
      },
    );

    assert.include(html, "katex");
    assert.include(html, "rank");
  });

  it("renders a double-escaped formula produced by JSON", function () {
    const richText =
      "张量 $B\\\\in\\\\mathbb{R}^{H\\\\times W\\\\times T}$ 的空间维度";
    const match = richText.match(/\$[\s\S]*?\$/)?.[0];
    assert.isDefined(match);
    const latex = (match ?? "").slice(1, -1).replace(/\\\\/g, "\\");
    const html = katex.renderToString(latex, {
      displayMode: false,
      throwOnError: true,
      trust: false,
    });

    assert.include(html, "katex");
  });
});
