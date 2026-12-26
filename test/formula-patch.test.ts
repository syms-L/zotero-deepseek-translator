import { assert } from "chai";
import type { InlineFormulaRun } from "../src/core/types";
import { buildRichTokens } from "../src/ui/translated-page";

describe("inline formula patches", function () {
  it("turns a restored formula into one atomic layout token", function () {
    const formula: InlineFormulaRun = {
      text: "B∈ℝH×W×T",
      rect: { x: 10, y: 20, width: 40, height: 8 },
      baseline: 26,
    };
    const context = {
      font: "",
      measureText(text: string) {
        return { width: text.length * 6 };
      },
    } as unknown as CanvasRenderingContext2D;

    const tokens = buildRichTokens(
      context,
      "给定背景张量 B∈ℝH×W×T，继续翻译。",
      [formula],
      1.5,
    );

    const patch = tokens.find((token) => token.kind === "formula");
    assert.isDefined(patch);
    assert.equal(patch?.kind, "formula");
    if (patch?.kind === "formula") {
      assert.equal(patch.formula.text, "B∈ℝH×W×T");
      assert.equal(patch.width, 60);
      assert.equal(patch.height, 12);
    }
  });

  it("places a formula by placeholder even when its text is not restored", function () {
    const formula: InlineFormulaRun = {
      text: "B∈ℝH×W×T",
      rect: { x: 10, y: 20, width: 40, height: 8 },
      baseline: 26,
      placeholder: 0,
    };
    const context = {
      font: "",
      measureText(text: string) {
        return { width: text.length * 6 };
      },
    } as unknown as CanvasRenderingContext2D;

    const tokens = buildRichTokens(
      context,
      "给定张量 ⟦0⟧ 后继续",
      [formula],
      1.5,
    );

    assert.equal(tokens.filter((token) => token.kind === "formula").length, 1);
  });
});
