import { assert } from "chai";
import {
  parseRichTranslationResponse,
  parseStructuredFormulaResponse,
} from "../src/core/translation-service";

describe("structured formula response", function () {
  it("accepts a whole paragraph containing KaTeX delimiters", function () {
    const parsed = parseRichTranslationResponse(
      JSON.stringify({
        translation: "张量 $B\\in\\mathbb{R}^{H\\times W\\times T}$ 的空间维度",
      }),
    );

    assert.isNotNull(parsed);
    assert.include(parsed?.translation ?? "", "$B\\in");
  });

  it("accepts translation plus MathML keyed by placeholder", function () {
    const parsed = parseStructuredFormulaResponse(
      JSON.stringify({
        translation: "张量 ⟦0⟧ 的空间维度",
        formulas: {
          "0": "<math><msup><mi>R</mi><mn>2</mn></msup></math>",
        },
      }),
      1,
    );

    assert.isNotNull(parsed);
    assert.equal(parsed?.translation, "张量 ⟦0⟧ 的空间维度");
    assert.include(parsed?.formulas["0"] ?? "", "<msup>");
  });

  it("rejects a response that drops the placeholder", function () {
    assert.isNull(
      parseStructuredFormulaResponse(
        JSON.stringify({
          translation: "张量",
          formulas: { "0": "<math><mi>B</mi></math>" },
        }),
        1,
      ),
    );
  });
});
