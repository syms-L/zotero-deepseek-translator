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
});
