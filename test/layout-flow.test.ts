import { assert } from "chai";
import type { BlockRect, SegmentRecord } from "../src/core/types";
import { resolveTranslationTop } from "../src/ui/translated-page";

describe("translated paragraph reflow", function () {
  const segment: SegmentRecord = {
    segmentID: "paragraph",
    attachmentID: 0,
    pageIndex: 0,
    ordinal: 0,
    kind: "paragraph",
    rect: { x: 20, y: 100, width: 250, height: 50 },
    fontSize: 10,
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

  it("does not jump above a formula that originally preceded it", function () {
    const formula: BlockRect = { x: 40, y: 70, width: 200, height: 20 };
    const top = resolveTranslationTop(30, 25, segment, [formula], 1);

    assert.equal(top, 100);
  });

  it("moves below a fixed region if the measured block would overlap it", function () {
    const formula: BlockRect = { x: 40, y: 90, width: 200, height: 20 };
    const top = resolveTranslationTop(30, 80, segment, [formula], 1);

    assert.equal(top, 112);
  });

  it("ignores fixed regions in another column", function () {
    const otherColumn: BlockRect = { x: 300, y: 70, width: 200, height: 20 };
    const top = resolveTranslationTop(30, 25, segment, [otherColumn], 1);

    assert.equal(top, 30);
  });
});
