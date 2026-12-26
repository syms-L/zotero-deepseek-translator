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

  it("rejects malformed structured JSON so retry can recover", function () {
    assert.isFalse(
      validateTranslation({
        sourceText: "This paper proposes a new method for multi-robot control.",
        targetText: "本文提出了一种用于多机器人控制的新方法。",
        provider: "deepseek",
        providerKind: "llm",
        targetLang: "zh-CN",
        allowStructured: true,
      }).valid,
    );
  });

  it("accepts structured JSON with unescaped LaTeX backslashes", function () {
    const singleSlashed =
      '{"translation":"对于任意参数 $\\alpha$ 与 $\\frac{1}{\\tau}$，该方法均保持稳定。"}'.replace(
        /\\\\/g,
        "\\",
      );
    assert.isTrue(
      validateTranslation({
        sourceText:
          "For any parameter alpha and 1/tau, the proposed method remains stable.",
        targetText: singleSlashed,
        provider: "deepseek",
        providerKind: "llm",
        targetLang: "zh-CN",
        allowStructured: true,
      }).valid,
    );
  });

  it("rejects LLM English prose echo instead of caching untranslated text", function () {
    const english =
      "In this paper, we propose a unified framework for robust visual tracking under occlusion.";
    assert.isFalse(
      validateTranslation({
        sourceText: english,
        targetText: JSON.stringify({ translation: english }),
        provider: "deepseek",
        providerKind: "llm",
        targetLang: "zh-CN",
        allowStructured: true,
      }).valid,
    );
  });

  it("rejects leaked prompt wrapper tags", function () {
    assert.isFalse(
      validateTranslation({
        sourceText: "We evaluate the method on three benchmarks.",
        targetText: JSON.stringify({
          translation:
            "<previous_context>上文</previous_context>我们在三个基准上评估了该方法。",
        }),
        provider: "deepseek",
        providerKind: "llm",
        targetLang: "zh-CN",
        allowStructured: true,
      }).valid,
    );
  });
});
