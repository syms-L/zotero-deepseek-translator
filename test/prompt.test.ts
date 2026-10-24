import { assert } from "chai";
import { buildFormulaMap, withFormulaMap } from "../src/core/prompt";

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
});
