import { assert } from "chai";
import {
  mergeDetachedParagraphTails,
  mergeInlineFormulaInterruptions,
  mergeTableContinuations,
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
});
