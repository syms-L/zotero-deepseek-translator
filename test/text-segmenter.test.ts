import { assert } from "chai";
import {
  hasNaturalLanguageClause,
  looksLikeOptimizationEquation,
  looksLikeSymbolOnlyEquation,
  protectSymbolSpans,
  repairFormulaPromptText,
  restoreSymbolSpans,
  startsWithNaturalWordEquation,
  stripPdfGlyphArtefacts,
} from "../src/core/text-segmenter";

describe("inline mathematics", function () {
  it("recognizes optimization objectives that look like prose", function () {
    assert.isTrue(
      looksLikeOptimizationEquation("minB jjP ⊥ D3−B3−C3Þjj2 þαjjB3jj :"),
    );
    assert.isTrue(
      looksLikeOptimizationEquation(
        "minC jjPS⊥ðD−B−CÞjjF þγ M∘jjC−fCNNðDÞjjF ,",
      ),
    );
    assert.isFalse(looksLikeOptimizationEquation("minimum value is zero"));
  });

  it("recognizes a symbol-only equation with no prose connectors", function () {
    assert.isTrue(looksLikeSymbolOnlyEquation("jjPS⊥ðZÞjj2F þβjjSjj1 þEpðSÞ"));
    assert.isFalse(
      looksLikeSymbolOnlyEquation("where B is the static background"),
    );
  });

  it("recognizes prose embedded in a math-heavy line", function () {
    assert.isTrue(
      hasNaturalLanguageClause(
        "[t,t+τnext], denoted as φij(t,τnext)=⟨vi(t)·vj(t)⟩. Then for bird-1, we",
      ),
    );
    assert.isFalse(hasNaturalLanguageClause("B3←Θα(PS⊥3(D3−C3)+PS3B)"));
    assert.isTrue(
      hasNaturalLanguageClause("x̂ij(t)=... is individual-j’s position vec-"),
    );
  });

  it("recognizes a prose-led equation fragment", function () {
    assert.isTrue(startsWithNaturalWordEquation("lowestL6=0."));
    assert.isFalse(startsWithNaturalWordEquation("B3←Θα(PS3B)"));
  });

  it("repairs PDF hat, norm and inner-product notation for the model", function () {
    const repaired = repairFormulaPromptText(
      "ifffv^i,x^ij= 0 and 1 +v^i x^ij=2 while x^ij(t)=xj t xi(t)=jjxj t xi jjt",
    );

    assert.include(repaired, "\\langle \\hat{v}_i, \\hat{x}_{ij}\\rangle");
    assert.include(repaired, "\\frac{1+\\hat{v}_i\\cdot\\hat{x}_{ij}}{2}");
    assert.include(repaired, "\\hat{x}_{ij}(t)=\\frac");
    assert.include(repaired, "\\lVert x_j(t)-x_i(t)\\rVert");
  });

  it("repairs the AMS summation and fraction equations", function () {
    const repaired = repairFormulaPromptText(
      "vit+ 1=v^i t + j2Siwij t v^j t and wij(t)= PMijMt,τ()t,τ",
    );

    assert.include(
      repaired,
      "v_i(t+1)=\\hat{v}_i(t)+\\sum_{j\\in S_i} w_{ij}(t)\\hat{v}_j(t)",
    );
    assert.include(
      repaired,
      "w_{ij}(t)=\\frac{M_{ij}(t,\\tau)}{\\sum_{j\\in S_i}M_{ij}(t,\\tau)}",
    );
  });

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
