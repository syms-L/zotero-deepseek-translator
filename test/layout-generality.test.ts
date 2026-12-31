import { assert } from "chai";
import { filterRunningHeaders } from "../src/adapters/pdf-blocks";
import {
  looksLikeFormula,
  looksLikeNumberedEquation,
  looksLikeProseLine,
} from "../src/core/text-segmenter";
import type { BlockRect, PageRecord, SegmentRecord } from "../src/core/types";
import {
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

describe("layout generality and positioning regressions (100-paper audit)", function () {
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
});
