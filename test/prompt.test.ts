import { assert } from "chai";
import { buildFormulaMap, withFormulaMap } from "../src/core/prompt";

describe("formula prompt context", function () {
  it("maps placeholders to the protected formula text", function () {
    assert.equal(
      buildFormulaMap(["B∈ℝHWT", "rank3(B)"]),
      "⟦0⟧ = B∈ℝHWT\n⟦1⟧ = rank3(B)",
    );
  });

  it("adds the map as context while retaining the placeholder text", function () {
    const prompt = withFormulaMap(
      "<text_to_translate>rank ⟦0⟧</text_to_translate>",
      buildFormulaMap(["B∈ℝHWT"]),
    );

    assert.include(prompt, "⟦0⟧ = B∈ℝHWT");
    assert.include(prompt, "<text_to_translate>rank ⟦0⟧");
    assert.match(prompt, /Output only the original placeholder identifiers/);
  });

  it("leaves the prompt unchanged when there are no formulas", function () {
    assert.equal(withFormulaMap("plain", ""), "plain");
  });
});
