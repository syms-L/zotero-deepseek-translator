import { assert } from "chai";
import {
  buildFormulaMap,
  buildRichSystemPrompt,
  buildUserPrompt,
  withFormulaMap,
} from "../src/core/prompt";

describe("formula prompt context", function () {
  it("maps placeholders to the protected formula text", function () {
    assert.equal(
      buildFormulaMap(["B∈ℝHWT", "rank3(B)"]),
      "⟦0⟧ = B∈ℝHWT\n\n⟦1⟧ = rank3(B)",
    );
  });

  it("adds the map as context while retaining the placeholder text", function () {
    const prompt = withFormulaMap(
      "<text_to_translate>rank ⟦0⟧</text_to_translate>",
      buildFormulaMap(["B∈ℝHWT"]),
    );

    assert.include(prompt, "⟦0⟧ = B∈ℝHWT");
    assert.include(prompt, "<text_to_translate>rank ⟦0⟧");
    assert.match(prompt, /Return one JSON object only/);
  });

  it("includes compact glyph geometry for anomalous formula runs", function () {
    const prompt = withFormulaMap(
      "translate",
      buildFormulaMap(
        ["B∈ℝ"],
        [
          {
            text: "B∈ℝ",
            rect: { x: 10, y: 20, width: 20, height: 8 },
            baseline: 26,
            glyphs: [
              {
                text: "B",
                font: "math",
                size: 8,
                x: 0,
                y: 6,
                width: 5,
              },
            ],
          },
        ],
      ),
    );

    assert.include(prompt, '"f":"math"');
    assert.include(prompt, '"s":8');
    assert.include(prompt, '"math"');
  });

  it("leaves the prompt unchanged when there are no formulas", function () {
    assert.equal(withFormulaMap("plain", ""), "plain");
  });

  it("builds a non-contradictory rich system prompt for KaTeX JSON output", function () {
    const prompt = buildRichSystemPrompt({
      targetLanguage: "Simplified Chinese",
      sourceLanguage: "en",
      translateReferences: false,
      customPrompt: "Use concise robotics terminology.",
    });

    assert.include(prompt, "$...$");
    assert.include(prompt, '{"translation": "..."}');
    assert.include(prompt, "Use concise robotics terminology.");
    assert.notInclude(prompt, "Never add markup of your own");
    assert.notInclude(prompt, "⟦0⟧");
  });

  it("includes document topic and respects context budget in user prompts", function () {
    const prompt = buildUserPrompt({
      sourceText: "The model converges quickly.",
      documentTopic: "Attention Is All You Need",
      previous: {
        sourceText: "A".repeat(800),
        targetText: "甲".repeat(800),
      },
      maxContextChars: 400,
    });

    assert.include(prompt, "<document_topic>");
    assert.include(prompt, "Attention Is All You Need");
    assert.isBelow(prompt.length, 700);
  });
});
