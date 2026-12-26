import { assert } from "chai";
import {
  hasNaturalLanguageClause,
  isPostReferenceSectionHeading,
  looksLikeOptimizationEquation,
  looksLikeProseLine,
  looksLikeReference,
  looksLikeSymbolOnlyEquation,
  looksLikeSymbolText,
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

  it("recognizes prose lines starting with section or list markers", function () {
    assert.isTrue(
      looksLikeProseLine("3.2 Experimental setup and evaluation metrics"),
    );
    assert.isTrue(
      looksLikeProseLine("(1) First, we train the encoder for 50 epochs."),
    );
    assert.isFalse(looksLikeProseLine("L = λ1 + λ2"));
  });

  it("does not misclassify natural prose containing a fraction glyph as symbol text", function () {
    assert.isFalse(
      looksLikeSymbolText(
        "More than ½ of the evaluated datasets achieved higher accuracy with our method.",
      ),
    );
    assert.isTrue(looksLikeSymbolText("1⁄4 v!iðtÞ 1⁄4 v0ðcosðφiÞ"));
  });

  it("detects post-reference sections such as appendices and methods", function () {
    assert.isTrue(
      isPostReferenceSectionHeading("Appendix A: Additional Proofs"),
    );
    assert.isTrue(isPostReferenceSectionHeading("Supplementary Information"));
    assert.isTrue(isPostReferenceSectionHeading("Methods"));
    assert.isTrue(isPostReferenceSectionHeading("附录 A 实验细节"));
    assert.isFalse(
      isPostReferenceSectionHeading(
        "See Appendix A for a detailed derivation of all bounds used in the experiments.",
      ),
    );
  });

  it("does not misclassify citation-dense review prose or figure captions as references", function () {
    const reviewParagraph =
      "One of the foremost uses of the Raspberry Pi is as a low-cost image and video recording device. Similarly, H. Watson used Raspberry Pi's to record owls (pers. comm. December 2020), while Tu et al. (2016) and T. Landgraf (2020) recorded honeybees. Fink and colleagues (P. Fink, 2021) tracked limpets.";
    const figureCaption =
      "FIGURE 3 A diverse range of Raspberry Pi applications: (a) plant phenotyping (Tausen et al., 2020), (n) long-term recording of fish (K. Laskowski & J. Jolles, 2021), (u) measurement of ants (A. Rathery, 2021)";
    const realReference =
      "Alarcón-Nieto, G., Graving, J. M., & Farine, D. R. (2018). An automated barcode tracking system. Methods in Ecology and Evolution, 9(6), 1536–1547.";

    assert.isFalse(looksLikeReference(reviewParagraph));
    assert.isFalse(looksLikeReference(figureCaption));
    assert.isTrue(looksLikeReference(realReference));
  });
});
