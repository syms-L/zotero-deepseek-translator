import { assert } from "chai";
import {
  protectSymbolSpans,
  restoreSymbolSpans,
  stripPdfGlyphArtefacts,
} from "../src/core/text-segmenter";

describe("inline mathematics", function () {
  it("protects a formula glued to the preceding prose", function () {
    const protected_ = protectSymbolSpans(
      "given a static background tensorB∈ℝHWT, we define",
    );

    assert.include(protected_.text, "tensor");
    assert.notInclude(protected_.text, "∈");
    assert.deepEqual(protected_.spans, ["B∈ℝHWT"]);
    assert.equal(
      restoreSymbolSpans(protected_.text, protected_.spans),
      "given a static background tensorB∈ℝHWT, we define",
    );
  });

  it("protects function notation and a complete rank formula", function () {
    const protected_ = protectSymbolSpans("rank3(B)=rank(B3)=Σjσj(B3)");

    assert.notInclude(protected_.text, "=");
    assert.deepEqual(protected_.spans, ["rank3(B)=rank(B3)=Σjσj(B3)"]);
  });

  it("repairs common symbol-font glyphs before translation", function () {
    assert.equal(stripPdfGlyphArtefacts("H\u0002W\u0002T"), "H×W×T");
    assert.equal(stripPdfGlyphArtefacts("rank3BÞð"), "rank3B()");
    assert.equal(stripPdfGlyphArtefacts("rank3BðÞ"), "rank3B()");
    assert.equal(
      stripPdfGlyphArtefacts("rank3BðÞ ¼rank B3ðÞ"),
      "rank3B() =rank B3()",
    );
    assert.equal(
      stripPdfGlyphArtefacts("rank Bð 3Þ ¼ ∑jjσ jðB3Þj1"),
      "rank(B3) = ∑j|σj(B3)|1",
    );
    assert.equal(
      stripPdfGlyphArtefacts("S∈f0, 1gH\u0002W\u0002T"),
      "S∈{0, 1}H×W×T",
    );
  });

  it("protects a mathematical function applied to a subscripted variable", function () {
    assert.deepEqual(protectSymbolSpans("rank(B3)").spans, ["rank(B3)"]);
  });
});
