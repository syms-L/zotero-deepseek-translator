import { assert } from "chai";
import { findInlineFormulaRuns } from "../src/adapters/pdf-blocks";

function code(str: string, x: number, fontName = "body", fontSize = 8) {
  return {
    str,
    x,
    x1: x + str.length * 4,
    baseline: 100,
    top: 100 - fontSize * 0.85,
    bottom: 100 + fontSize * 0.3,
    fontSize,
    fontName,
  };
}

describe("inline formula regions", function () {
  it("keeps superscript dimensions with the tensor formula", function () {
    const runs = findInlineFormulaRuns([
      code("tensor", 0),
      code("B", 25, "math"),
      code("∈", 30, "math"),
      code("ℝ", 35, "math"),
      code("H", 41, "body", 5.5),
      code("×", 44, "math"),
      code("W", 47, "body", 5.5),
      code("×", 50, "math"),
      code("T", 53, "body", 5.5),
      code(",", 56),
      code("pixels", 58),
    ]);

    assert.equal(runs.length, 1);
    assert.equal(runs[0].text, "B∈ℝH×W×T");
    assert.closeTo(runs[0].rect.x, 24.6, 0.01);
    assert.notInclude(runs[0].text, "pixels");
  });

  it("includes a function word and its script in the formula region", function () {
    const runs = findInlineFormulaRuns([
      code("rank", 0, "italic"),
      code("3", 16, "italic", 5.5),
      code("(", 19),
      code("B", 22, "math"),
      code(")", 27),
      code("=", 30, "math"),
    ]);

    assert.equal(runs.length, 1);
    assert.equal(runs[0].text, "rank3(B)=");
  });

  it("keeps a membership set and its superscript in one patch", function () {
    const runs = findInlineFormulaRuns([
      code("S", 0, "math"),
      code("∈", 5, "math"),
      code("f", 10, "math"),
      code("0, 1", 14),
      code("g", 25, "math"),
      code("H", 29, "body", 5.5),
      code("×", 32, "math"),
      code("W", 35, "body", 5.5),
      code("×", 38, "math"),
      code("T", 41, "body", 5.5),
      code("as the foreground support", 45),
    ]);

    assert.equal(runs.length, 1);
    assert.equal(runs[0].text, "S∈{0, 1}H×W×T");
  });

  it("does not absorb following prose into a formula item", function () {
    const runs = findInlineFormulaRuns([
      code("x", 0, "math"),
      code("^", 4, "math"),
      code("ij", 8, "math", 5.5),
      code("= 0, it means that the neighbor", 20, "body"),
    ]);

    assert.isAtLeast(runs.length, 1);
    assert.notInclude(runs[0].text, "means");
    assert.notInclude(runs[0].text, "neighbor");
  });
});
