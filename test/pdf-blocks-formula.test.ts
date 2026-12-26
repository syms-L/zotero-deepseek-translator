import { assert } from "chai";
import {
  assignColumn,
  buildColumnZones,
  buildZebraGroups,
  crossesZebraRowBoundary,
  extendOffsetBaselineCorridors,
  filterRunningHeaders,
  findProtectedCaptionChars,
  mergeDetachedParagraphTails,
  mergeHorizontalStripes,
  mergeInlineFormulaInterruptions,
  mergeTableContinuations,
  normalizeSpacedLabel,
  type PageBlock,
} from "../src/adapters/pdf-blocks";

describe("inline formula interruptions", function () {
  it("reattaches a full-width paragraph's short final line", function () {
    const paragraph: PageBlock = {
      kind: "paragraph",
      text: "The abstract ends with quantitative metrics",
      rect: { x: 200, y: 10, width: 350, height: 40 },
      fontSize: 8,
      indent: 0,
      column: -1,
    };
    const sideNote: PageBlock = {
      kind: "paragraph",
      text: "Article history",
      rect: { x: 40, y: 20, width: 120, height: 20 },
      fontSize: 6,
      indent: 0,
      column: 0,
    };
    const tail: PageBlock = {
      kind: "paragraph",
      text: "and visual quality.",
      rect: { x: 200, y: 51, width: 80, height: 8 },
      fontSize: 8,
      indent: 0,
      column: 0,
    };

    const blocks = mergeDetachedParagraphTails(
      [paragraph, sideNote, tail],
      600,
    );

    assert.lengthOf(blocks, 2);
    assert.include(blocks[0].text, "and visual quality.");
  });

  it("rejoins prose split by a small fraction row", function () {
    const before: PageBlock = {
      kind: "paragraph",
      text: "normalization w1j(t,tpre) from the",
      rect: { x: 40, y: 10, width: 220, height: 30 },
      fontSize: 8,
      indent: 0,
      column: 0,
    };
    const formula: PageBlock = {
      kind: "formula",
      text: "j2S1M1j(t,tpre)",
      rect: { x: 220, y: 34, width: 35, height: 9 },
      fontSize: 4,
      indent: 0,
      column: 0,
    };
    const after: PageBlock = {
      kind: "paragraph",
      text: "focal bird-1 within the past period",
      rect: { x: 40, y: 45, width: 220, height: 20 },
      fontSize: 8,
      indent: 0,
      column: 0,
    };

    const blocks = mergeInlineFormulaInterruptions(
      [before, formula, after],
      300,
    );

    assert.lengthOf(blocks, 1);
    assert.equal(blocks[0].kind, "paragraph");
    assert.include(blocks[0].text, "j2S1M1j(t,tpre)");
    assert.include(blocks[0].text, "focal bird-1");
    assert.deepEqual(blocks[0].inlineFormulas?.[0]?.rect, formula.rect);
  });

  it("merges table clusters split by a tall formula row", function () {
    const tables = mergeTableContinuations([
      {
        gutters: [],
        region: {
          rect: { x: 150, y: 300, width: 380, height: 240 },
          rowTops: [305, 315],
          text: "System Cellular automata",
          fontSize: 7,
        },
      },
      {
        gutters: [],
        region: {
          rect: { x: 150, y: 582, width: 380, height: 65 },
          rowTops: [590, 640],
          text: "velocity equations",
          fontSize: 7,
        },
      },
    ]);

    assert.lengthOf(tables, 1);
    assert.equal(tables[0].region.rect.height, 347);
    assert.lengthOf(tables[0].region.rowTops, 4);
  });

  it("keeps short tails of an asymmetric right column in the same column", function () {
    const pageWidth = 600;
    const makeLine = (top: number, x0: number, x1: number, text: string) => ({
      top,
      bottom: top + 10,
      x0,
      x1,
      fontSize: 9,
      text,
      mathFont: false,
      fontName: "body",
      mixedSizes: false,
      inlineFormulas: [],
    });
    const title = makeLine(
      30,
      35,
      520,
      "Broad-scale applications of Raspberry Pi",
    );
    const sidebar = makeLine(120, 35, 150, "Funding information");
    const abstractFull = makeLine(
      120,
      180,
      540,
      "1. The field of biology has seen tremendous technological progress",
    );
    const abstractTail = makeLine(145, 195, 250, "ise this field.");
    const midAbstract1 = makeLine(
      275,
      180,
      540,
      "3. Since its release in 2012, the Raspberry Pi has been increasingly",
    );
    const midAbstract2 = makeLine(315, 195, 245, "is still limited.");
    const lowerAbstract = makeLine(
      345,
      180,
      540,
      "4. The broad capabilities of the Raspberry Pi make it a great tool",
    );
    const lowerTail = makeLine(365, 195, 255, "the macro-scale.");
    const keywordsHeading = makeLine(390, 180, 230, "KEYWORDS");
    const footer = makeLine(
      430,
      35,
      550,
      "This is an open access article under the terms of the Creative Commons License.",
    );
    const lines = [
      title,
      sidebar,
      abstractFull,
      abstractTail,
      midAbstract1,
      midAbstract2,
      lowerAbstract,
      lowerTail,
      keywordsHeading,
      footer,
    ];
    // Asymmetric gutter at x=152..176 (25-29% of page), active only beside the short sidebar.
    const zones = buildColumnZones(lines, [
      { lo: 152, hi: 176, rows: 10, top: 110, bottom: 260 },
    ]);

    assert.equal(assignColumn(title, zones, pageWidth), -1);
    assert.equal(assignColumn(sidebar, zones, pageWidth), 0);
    assert.equal(assignColumn(abstractFull, zones, pageWidth), 1);
    assert.equal(assignColumn(abstractTail, zones, pageWidth), 1);
    assert.equal(assignColumn(midAbstract1, zones, pageWidth), 1);
    assert.equal(assignColumn(midAbstract2, zones, pageWidth), 1);
    assert.equal(assignColumn(lowerAbstract, zones, pageWidth), 1);
    assert.equal(assignColumn(lowerTail, zones, pageWidth), 1);
    assert.equal(assignColumn(keywordsHeading, zones, pageWidth), 1);
    assert.equal(assignColumn(footer, zones, pageWidth), -1);
  });

  it("extends a two-column corridor across offset-baseline boxed regions like BOX 1", function () {
    const makeRow = (top: number, x0: number, x1: number, text: string) => [
      {
        str: text,
        x: x0,
        x1,
        baseline: top + 8,
        top,
        bottom: top + 10,
        fontSize: 9,
        fontName: "body",
      },
    ];
    // Top half has staggered baselines between left body and right BOX 1;
    // bottom half has aligned two-column prose generating the seed corridor.
    const rows = [
      [
        ...makeRow(65, 40, 280, "battery-powered Raspberry Pi"),
        ...makeRow(65, 315, 540, "BOX 1 The Raspberry Pi as a tool"),
      ],
      makeRow(78, 40, 280, "left line 2"),
      makeRow(83, 315, 540, "box line 2"),
      makeRow(92, 40, 280, "left line 3"),
      makeRow(97, 315, 540, "box line 3"),
      makeRow(106, 40, 280, "left line 4"),
      makeRow(111, 315, 540, "box line 4"),
      makeRow(120, 40, 280, "left line 5"),
      makeRow(125, 315, 540, "box line 5"),
      makeRow(500, 40, 280, "lower left"),
      makeRow(500, 306, 550, "lower right"),
    ];
    const extended = extendOffsetBaselineCorridors(
      rows,
      [{ lo: 282, hi: 306, rows: 12, top: 480, bottom: 720 }],
      600,
      [],
    );

    assert.lengthOf(extended, 1);
    assert.isAtMost(extended[0].top, 65);
  });

  it("splits single-column zebra-striped list rows cleanly while keeping multi-line rows intact", function () {
    const groups = buildZebraGroups([
      { x: 40, y: 100, width: 240, height: 14 },
      { x: 40, y: 130, width: 240, height: 24 },
      { x: 40, y: 170, width: 240, height: 14 },
    ]);
    assert.lengthOf(groups, 1);
    const makeLine = (top: number, text: string) => ({
      top,
      bottom: top + 9,
      x0: 44,
      x1: 270,
      fontSize: 8.5,
      text,
      mathFont: false,
      fontName: "body",
      mixedSizes: false,
      inlineFormulas: [],
    });

    // Two lines inside the same gray stripe stay merged.
    assert.isFalse(
      crossesZebraRowBoundary(
        makeLine(132, "Large number of dedicated interfaces"),
        makeLine(142, "to connect a wide range of sensors"),
        groups,
      ),
    );
    // Moving from gray stripe (100..114) to white row (116..125) splits.
    assert.isTrue(
      crossesZebraRowBoundary(
        makeLine(102, "Advantages"),
        makeLine(118, "Large processing power in a compact board"),
        groups,
      ),
    );
  });

  it("filters isolated journal running headers and page footers", function () {
    const makeLine = (top: number, text: string, fontSize = 8.5) => ({
      top,
      bottom: top + fontSize,
      x0: 40,
      x1: 540,
      fontSize,
      text,
      mathFont: false,
      fontName: "body",
      mixedSizes: false,
      inlineFormulas: [],
    });
    const lines = [
      makeLine(24, "1566 | Methods in Ecology and Evolution JOLLES", 8),
      makeLine(80, "4.1 | The Raspberry Pi as a dedicated device", 11),
      makeLine(110, "One of the foremost uses of the Raspberry Pi.", 9.5),
      makeLine(200, "Another body paragraph line.", 9.5),
      makeLine(762, "Communications Biology | (2024) 7:1586 2", 8),
    ];
    const kept = filterRunningHeaders(lines, 790);

    assert.lengthOf(kept, 3);
    assert.isTrue(kept.every((line) => !line.text.includes("1566")));
    assert.isTrue(kept.every((line) => !line.text.includes("7:1586 2")));
  });

  it("protects multi-line captions even when FIGURE and number are split into separate text items", function () {
    const ch = (str: string, x: number, top: number) => ({
      str,
      x,
      x1: x + str.length * 4,
      baseline: top + 7,
      top,
      bottom: top + 9,
      fontSize: 8,
      fontName: "caption",
    });
    const axisLabel = ch("Year", 120, 620);
    const figWord = ch("FIGURE", 40, 645);
    const figNum = ch("2", 74, 645);
    const line1Body = ch("Number of empirical studies", 86, 645);
    const line2 = ch("domain, that used the Raspberry Pi", 40, 657);
    const protectedSet = findProtectedCaptionChars([
      axisLabel,
      figWord,
      figNum,
      line1Body,
      line2,
    ]);

    assert.isFalse(protectedSet.has(axisLabel));
    assert.isTrue(protectedSet.has(figWord));
    assert.isTrue(protectedSet.has(figNum));
    assert.isTrue(protectedSet.has(line1Body));
    assert.isTrue(protectedSet.has(line2));
  });

  it("normalizes letter-spaced publisher labels and merges cell-level zebra stripes", function () {
    assert.equal(
      normalizeSpacedLabel("F I G U R E 2 Number of studies"),
      "FIGURE 2 Number of studies",
    );
    assert.equal(normalizeSpacedLabel("TA B L E 1 Summary"), "TABLE 1 Summary");
    assert.equal(normalizeSpacedLabel("K E Y W O R D S"), "KEYWORDS");

    const stripes = mergeHorizontalStripes([
      { x: 46, y: 370, width: 93, height: 14 },
      { x: 139, y: 370, width: 134, height: 14 },
      { x: 273, y: 370, width: 108, height: 14 },
      { x: 46, y: 400, width: 93, height: 14 },
      { x: 139, y: 400, width: 134, height: 14 },
      { x: 273, y: 400, width: 108, height: 14 },
    ]);
    assert.lengthOf(stripes, 2);
    assert.isAtLeast(stripes[0].width, 330);
    assert.isAtLeast(stripes[1].width, 330);
  });

  it("filters IEEE running page-number headers and publisher download footers", function () {
    const makeLine = (top: number, text: string, fontSize = 7) => ({
      top,
      bottom: top + fontSize,
      x0: 42,
      x1: 540,
      fontSize,
      text,
      mathFont: false,
      fontName: "meta",
      mixedSizes: false,
      inlineFormulas: [],
    });
    const lines = [
      makeLine(32, "2738 IEEE TRANSACTIONS ON ROBOTICS, VOL. 40, 2024"),
      makeLine(120, "Normal body paragraph in the middle of the page.", 10),
      makeLine(200, "Another body paragraph line.", 10),
      makeLine(
        764,
        "Authorized licensed use limited to: SUN YAT-SEN UNIVERSITY. Downloaded on April 02,2026 at 15:39:33 UTC from IEEE Xplore. Restrictions apply.",
      ),
    ];
    const kept = filterRunningHeaders(lines, 792);
    assert.lengthOf(kept, 2);
    assert.isTrue(kept.every((line) => !line.text.includes("IEEE Xplore")));
    assert.isTrue(kept.every((line) => !line.text.startsWith("2738 ")));
  });
});
