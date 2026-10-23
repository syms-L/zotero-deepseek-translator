import { assert } from "chai";
import { buildWorkspaceTabTitle } from "../src/integration/tabs-host";

function attachment(paperTitle: string, attachmentTitle: string): Zotero.Item {
  return {
    id: 42,
    parentItem: {
      getField(field: string) {
        return field === "title" ? paperTitle : "";
      },
    },
    getField(field: string) {
      return field === "title" ? attachmentTitle : "";
    },
  } as unknown as Zotero.Item;
}

describe("workspace tab title", function () {
  it("prefixes the parent paper title with the workspace marker", function () {
    assert.equal(
      buildWorkspaceTabTitle(
        attachment("Learning dynamic background", "Full Text PDF"),
      ),
      "🐋Learning dynamic background",
    );
  });

  it("falls back to the attachment title for a standalone PDF", function () {
    assert.equal(
      buildWorkspaceTabTitle(attachment("", "Standalone paper")),
      "🐋Standalone paper",
    );
  });
});
