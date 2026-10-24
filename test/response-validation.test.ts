import { assert } from "chai";
import { validateTranslation } from "../src/adapters/response-validation";

describe("structured response validation", function () {
  const response = (): string =>
    JSON.stringify({
      translation: "这是译文 ⟦0⟧",
      formulas: { "0": "<math><mi>B</mi></math>" },
    });

  it("allows the requested JSON response for prompt-driven formulas", function () {
    assert.isTrue(
      validateTranslation({
        sourceText: "given tensor ⟦0⟧",
        targetText: response(),
        provider: "math-test",
        providerKind: "llm",
        targetLang: "zh-CN",
        allowStructured: true,
      }).valid,
    );
  });

  it("still rejects JSON from providers that were not asked for it", function () {
    assert.isFalse(
      validateTranslation({
        sourceText: "given tensor ⟦0⟧",
        targetText: response(),
        provider: "math-test",
        providerKind: "llm",
        targetLang: "zh-CN",
      }).valid,
    );
  });
});
