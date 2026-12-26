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

  it("repairs unescaped LaTeX backslashes and JSON escape collisions", function () {
    const raw =
      '```json\n{"translation":"当时间窗口为 $\\tau$ 且 $\\frac{\\alpha + \\beta}{\\nabla f} \\right)$ 成立时"}\n```';
    // Simulate a model emitting single backslashes directly in raw JSON text.
    const singleSlashed = raw.replace(/\\\\/g, "\\");
    const parsed = parseRichTranslationResponse(singleSlashed);

    assert.isNotNull(parsed);
    assert.include(parsed?.translation ?? "", "$\\tau$");
    assert.include(
      parsed?.translation ?? "",
      "\\frac{\\alpha + \\beta}{\\nabla f}",
    );
    assert.include(parsed?.translation ?? "", "\\right)");
    assert.notMatch(parsed?.translation ?? "", /[\t\b\f\r]/);
  });

  it("extracts JSON surrounded by brief stray text and strips leaked tags", function () {
    const raw =
      'Here is the JSON:\n{"translation":"<text_to_translate>本文提出了一种新方法。</text_to_translate>"}';
    const parsed = parseRichTranslationResponse(raw);

    assert.isNotNull(parsed);
    assert.equal(parsed?.translation, "本文提出了一种新方法。");
  });
});
