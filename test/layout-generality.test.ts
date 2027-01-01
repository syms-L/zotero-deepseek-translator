import { assert } from "chai";
import {
  computeFontScaleCorrections,
  filterRunningHeaders,
  overlapsForm,
  refineRuledTables,
} from "../src/adapters/pdf-blocks";
import {
  looksLikeFormula,
  looksLikeMultiAssignment,
  looksLikeNumberedEquation,
  looksLikeProseLine,
  looksLikeSymbolOnlyEquation,
} from "../src/core/text-segmenter";
import type { BlockRect, PageRecord, SegmentRecord } from "../src/core/types";
import {
  blockTypography,
  collectFixedLayoutRegions,
  finalizeBlockTop,
  proposeBlockTop,
  resolveTranslationTop,
  type PlacedBlockBox,
} from "../src/ui/translated-page";

function makeSegment(
  id: string,
  rect: BlockRect,
  fontSize = 10,
): SegmentRecord {
  return {
    segmentID: id,
    attachmentID: 1,
    pageIndex: 0,
    ordinal: 0,
    kind: "paragraph",
    rect,
    fontSize,
    indent: 0,
    column: 0,
    sourceText: "source",
    sourceHash: "",
    targetText: "译文",
    status: "done",
    attempts: 1,
    errorCode: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("PDF layout and positioning regressions", function () {
  it("absorbs small vertical growth inside whitespace instead of snowballing drift across large gaps", function () {
    const placed: PlacedBlockBox[] = [
      {
        left: 40,
        right: 280,
        top: 100,
        bottom: 208, // grew +8pt over sourceBottom=200
        sourceTop: 100,
        sourceBottom: 200,
      },
    ];
    // Next block sits below a 200pt figure gap at y=420: must stay anchored at 420
    assert.equal(proposeBlockTop(40, 280, 420, placed), 420);
    // Next block sits after a 14pt paragraph gap at y=214: 208 + 4 = 212 <= 214, stays at 214
    assert.equal(proposeBlockTop(40, 280, 214, placed), 214);
  });

  it("never teleports a paragraph below an enclosing backdrop or a fixed region starting below its top", function () {
    const seg = makeSegment("p1", { x: 40, y: 372, width: 420, height: 300 });
    const innerFormula: BlockRect = { x: 200, y: 620, width: 90, height: 18 };
    const backdrop: BlockRect = { x: 20, y: 350, width: 460, height: 360 };

    const top1 = resolveTranslationTop(372, 310, seg, [innerFormula], 1);
    assert.equal(top1, 372);

    const top2 = resolveTranslationTop(372, 310, seg, [backdrop], 1);
    assert.equal(top2, 372);
  });

  it("excludes full-page backdrop images and thin margin stripes from fixed layout regions", function () {
    const page: PageRecord = {
      attachmentID: 1,
      pageIndex: 0,
      width: 585,
      height: 783,
      images: [
        { x: 0, y: 0, width: 560, height: 760 }, // full-page backdrop (93%)
        { x: 0, y: 0, width: 19, height: 782 }, // thin margin stripe
        { x: 50, y: 200, width: 240, height: 180 }, // real content figure
      ],
      imageCount: 3,
      displayLabel: null,
      text: "",
      textHash: "",
      segments: [],
      status: "done",
      doneCount: 0,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    };
    const regions = collectFixedLayoutRegions(page);
    assert.equal(regions.length, 1);
    assert.equal(regions[0].x, 50);
  });

  it("uses tight 0.5px separation for tightly packed single-line bullet lists", function () {
    const placed: PlacedBlockBox[] = [
      {
        left: 44,
        right: 200,
        top: 289,
        bottom: 300,
        sourceTop: 289,
        sourceBottom: 300,
      },
    ];
    // Tight list item whose sourceTop=299 is < 1pt from previous sourceBottom=300
    const seg = makeSegment(
      "b2",
      { x: 44, y: 299, width: 180, height: 11 },
      8.3,
    );
    const proposed = proposeBlockTop(44, 224, 299, placed);
    const finalTop = finalizeBlockTop(proposed, 11, seg, [], placed, 1);
    assert.equal(finalTop, 300.5);
  });

  it("detects numbered display equations with word-like subscripts and orphan numbers", function () {
    assert.isTrue(
      looksLikeNumberedEquation("Igen, Imask,{Imask,k}Mk=1 = R(F,Pcam), (8)"),
    );
    assert.isTrue(
      looksLikeNumberedEquation(
        "vfrictmaxij = max vfrict;Drij rfrict0 ;africt;pfrict ; (5)",
      ),
    );
    assert.isTrue(looksLikeNumberedEquation("(1-1)"));
    assert.isTrue(looksLikeFormula("𝐷(𝑥)"));
    assert.isFalse(
      looksLikeNumberedEquation(
        "We compare the proposed method with baseline models in Table (2)",
      ),
    );
  });

  it("recognizes CJK body prose lines and filters pipe-separated vol/no and N-of-M footers", function () {
    assert.isTrue(
      looksLikeProseLine("基于真实鸟群轨迹的参数化合成与渲染方法研究"),
    );

    const mk = (top: number, text: string, fontSize = 8) => ({
      top,
      bottom: top + fontSize * 1.15,
      x0: 38,
      x1: 500,
      fontSize,
      text,
      mathFont: false,
      fontName: "body",
      mixedSizes: false,
      inlineFormulas: [],
    });
    const lines = [
      mk(24, "11 of 16", 8),
      mk(100, "First body paragraph line with normal content.", 10),
      mk(120, "Second body paragraph line with normal content.", 10),
      mk(140, "Third body paragraph line with normal content.", 10),
      mk(
        750,
        "Pearce et al. PNAS | July 22, 2014 | vol. 111 | no. 29 | 10422",
        6.5,
      ),
    ];
    const kept = filterRunningHeaders(lines, 783);
    assert.equal(kept.length, 3);
    assert.isTrue(kept.every((l) => !l.text.includes("11 of 16")));
    assert.isTrue(kept.every((l) => !l.text.includes("vol. 111")));
  });

  const pageWith = (segments: SegmentRecord[]): PageRecord => ({
    attachmentID: 1,
    pageIndex: 0,
    width: 600,
    height: 800,
    images: [],
    imageCount: 0,
    displayLabel: null,
    text: "",
    textHash: "",
    segments,
    status: "done",
    doneCount: segments.length,
    error: null,
    createdAt: 0,
    updatedAt: 0,
  });

  it("measures dense lists against the next visible same-column line", function () {
    const item = (id: string, x: number, y: number) =>
      makeSegment(id, { x, y, width: 200, height: 10 });
    const page = pageWith([
      item("a", 30, 65),
      item("b", 280, 68),
      item("hide", 30, 71),
      item("c", 30, 78),
    ]);
    const style = blockTypography(page, 0, 130, [], 2, new Set(["hide"]));
    assert.closeTo(style.leading, 1.275, 0.001);
    assert.equal(style.heightBudget, 25.5);
    const drifted = blockTypography(page, 0, 135, [], 2, new Set(["hide"]));
    assert.closeTo(drifted.heightBudget!, 20.5, 0.001);
  });

  it("uses the actual remaining space at the page edge or a figure", function () {
    const item = makeSegment("body", {
      x: 30,
      y: 680,
      width: 240,
      height: 110,
    });
    const page = pageWith([item]);
    assert.isUndefined(blockTypography(page, 0, 680, [], 1).heightBudget);
    assert.equal(blockTypography(page, 0, 696, [], 1).heightBudget, 102);
    const fixed = [{ x: 30, y: 792, width: 240, height: 8 }];
    assert.equal(blockTypography(page, 0, 696, fixed, 1).heightBudget, 94.5);
  });

  it("keeps original spacing in a stack with sub-two-point gaps", function () {
    const placed: PlacedBlockBox[] = [];
    for (let i = 0; i < 40; i++) {
      const y = 50 + 11.25 * i;
      const top = proposeBlockTop(40, 270, y, placed);
      assert.equal(top, y);
      placed.push({
        left: 40,
        right: 270,
        top,
        bottom: top + 10,
        sourceTop: y,
        sourceBottom: y + 10,
      });
    }
  });

  it("corrects inflated CJK em sizes without changing Latin or normal CJK fonts", function () {
    const handle = {
      util: { transform: (_a: number[], b: number[]) => b },
      viewportTransform: [1, 0, 0, 1, 0, 0],
    };
    const runs = ["甲乙丙丁", "文献综述"].flatMap((str) => [
      {
        str,
        width: 36,
        height: 18,
        fontName: "wide",
        transform: [18, 0, 0, 18, 0, 0],
      },
      {
        str,
        width: 36,
        height: 9,
        fontName: "body",
        transform: [9, 0, 0, 9, 0, 0],
      },
      {
        str: "test",
        width: 20,
        height: 10,
        fontName: "latin",
        transform: [10, 0, 0, 10, 0, 0],
      },
    ]);
    assert.deepEqual(
      [...computeFontScaleCorrections(runs, handle)],
      [["wide", 0.5]],
    );
  });

  it("recognizes chained assignments, keeping prose and sample sizes translatable", function () {
    for (const text of [
      "AB = 2BC; CD = DE = AD = 2:5BC:",
      "Hx = d cose = d cosu2 Hy = d sine = d sinu2",
      "Jq33 = Pz l4swd3; Jx12 = 0; Jx13 = Pzrsad1;",
    ]) {
      assert.isTrue(looksLikeMultiAssignment(text), text);
      assert.isTrue(looksLikeFormula(text), text);
    }
    for (const text of [
      "For x = 1, y = 2 and z = 3 we ran the model.",
      "Cases (n=30), controls (n=32), other (n=14)",
      "当 x=1，y=2，z=3 时算法终止。",
      "Mercury: center distance = 32.8 mm, pin radius = 12.3 mm",
    ]) {
      assert.isFalse(looksLikeMultiAssignment(text), text);
    }
  });

  it("protects symbolic bounds without hiding surrounding sentences", function () {
    assert.isTrue(
      looksLikeSymbolOnlyEquation(
        "≥ a,bmax∈A∥E W(Hθ(x))|A = a −E W(Hθ(x))|A = b ∥",
      ),
    );
    assert.isTrue(looksLikeSymbolOnlyEquation("ď maxs,a 2γ Mρ2eMα"));
    assert.isTrue(
      looksLikeNumberedEquation("L = E(x,a)∼X ×A L a, C(H(x)), (2)"),
    );
    assert.isFalse(
      looksLikeSymbolOnlyEquation(
        "We compare the two bounds when a ∈ A and b = 2.",
      ),
    );
    assert.isFalse(looksLikeNumberedEquation("当 x = 2 时，使用公式 (1)"));
  });

  it("retains visible text in repeated cropped PDF figures and ignores the hidden margins", function () {
    const clips = [
      { x: 40, y: 110, width: 200, height: 80 },
      { x: 40, y: 330, width: 200, height: 80 },
    ];
    assert.isTrue(overlapsForm(clips, 55, 130, 50, 10));
    assert.isTrue(overlapsForm(clips, 35, 340, 40, 10));
    assert.isFalse(overlapsForm(clips, 55, 250, 100, 10));
    assert.isFalse(overlapsForm(clips, 300, 130, 15, 10));
  });

  it("keeps a staggered three-line table inside its own column", function () {
    const cell = (str: string, x: number, baseline: number) => ({
      str,
      x,
      x1: x + 42,
      baseline,
      top: baseline - 8,
      bottom: baseline + 2,
      fontSize: 9,
      fontName: "body",
    });
    const rows = [110, 128, 144].map((y, i) => [
      cell("left column prose", 40, y),
      cell("item", 310, y),
      cell(i ? "42" : "score", 434, y),
    ]);
    rows.splice(2, 0, [cell("wrapped", 310, 137)]);
    const rules = [98, 115, 149].map((y) => ({
      x: 305,
      y,
      width: 190,
      height: 1,
    }));
    const tables = refineRuledTables([], rows, rules, []);
    assert.lengthOf(tables, 1);
    assert.equal(tables[0].region.rect.x, 310);
    assert.include(tables[0].region.text, "wrapped");
    assert.notInclude(tables[0].region.text, "prose");
    assert.isEmpty(refineRuledTables([], rows, rules.slice(0, 2), []));
    assert.isEmpty(
      refineRuledTables([], rows, rules, [
        { x: 310, y: 120, width: 140, height: 80 },
      ]),
    );
    const prose = rows.map((row) =>
      row.map((c) => ({
        ...c,
        str: "This is the text of a regular paragraph that spans the column.",
      })),
    );
    assert.isEmpty(refineRuledTables([], prose, rules, []));
  });

  it("never teleports a paragraph below an inset figure or overlapping OCR image strip", function () {
    // IEEE graphical abstract inset at right half of abstract (y=190..312 inside y=188..383)
    const abs = makeSegment("abs", { x: 51, y: 188, width: 510, height: 195 });
    const insetFigure: BlockRect = { x: 327, y: 190, width: 225, height: 122 };
    assert.equal(resolveTranslationTop(188, 120, abs, [insetFigure], 1), 188);

    // Partial OCR image chunk overlapping >45% of a paragraph from slightly above
    const para = makeSegment("ocr", {
      x: 329,
      y: 369,
      width: 254,
      height: 155,
    });
    const ocrChunk: BlockRect = { x: 329, y: 360, width: 252, height: 105 };
    assert.equal(resolveTranslationTop(369, 140, para, [ocrChunk], 1), 369);
  });

  it("protects gradient sums, operator-led numbered continuations, radical extenders, and garbled CMap noise", function () {
    assert.isTrue(
      looksLikeFormula(
        "ui,rob = −∇iUi,introbrob − ∇iUi,rob-tarrob − ∇iUi,reprob − ∇iUi,visrob",
      ),
    );
    assert.isTrue(
      looksLikeNumberedEquation(
        "×P({v, w} available at time t|Ft0,{v, w} rings at a time (49)",
      ),
    );
    for (const radical of [
      "qffiffiffiffiffiffiffiffiffiffiffi",
      "rffiffiffiffiffiffiffiffiffiffiffi",
      "2sffiffiffiffiffiffiffiffiffi",
    ]) {
      assert.isTrue(looksLikeSymbolOnlyEquation(radical), radical);
    }
    for (const garbled of [
      "1B=E1+<;3E.=,BE+=1?=<;3E.=,BE7,3,BE",
      "!KKK!KKK > !MKK ®ã yCJNK",
      "(¡01&",
    ]) {
      assert.isTrue(looksLikeSymbolOnlyEquation(garbled), garbled);
    }
    assert.isFalse(
      looksLikeSymbolOnlyEquation(
        "We evaluated the model (accuracy = 95.4%) on standard test benchmarks.",
      ),
    );
  });

  it("classifies Word/MathType vector-operator equations and mid-line radical extenders without misclassifying prose", function () {
    assert.isFalse(
      looksLikeProseLine(
        "ui,rob = −∇iUi,introbrob − ∇iUi,rob-tarrob − ∇iUi,reprob − ∇iUi,visrob",
      ),
    );
    for (const eq of [
      "xk1 f (xk k| )Fk(xk xk k| ) k (3.40)",
      "K12 1 3 T 12 2 3 T",
      "S 1ijobj(Ci Ci)2",
      "3pffiffiffi r4\\\\ 21 R pffiffiffi",
      "qffiffi Tct Tct Tct Tct",
    ]) {
      assert.isTrue(looksLikeSymbolOnlyEquation(eq), eq);
    }
    assert.isTrue(
      looksLikeFormula(">:Pe + gt−i=gsgs + 1 , if i〠=gsLunder:i= 0&i〠"),
    );
    for (const prose of [
      "Input: Feature matrix B ∈ Rn×M, penalty matrix P ∈ RM×M Compute:",
      "We note that Cqi = cos(qi) and Sqi = sin(qi) represent the rotation terms.",
      "Rui Zhang , He Guo , Darius Andriukaitis , Yongbo Li",
    ]) {
      assert.isFalse(looksLikeSymbolOnlyEquation(prose), prose);
    }
  });
});
