import { assert } from "chai";
import {
  clampReaderSplit,
  getReaderLayoutMode,
  getReaderSplit,
  normalizedPageScrollRatio,
  normalizedHorizontalRatio,
  normalizedScrollRatio,
  parseReaderLayoutMode,
  readerPageIndexToNumber,
  readerPageNumberToIndex,
} from "../src/core/reader-layout";
import {
  SelectionTranslationSession,
  validateSelection,
} from "../src/core/selection-translation";
import { config } from "../package.json";
import { toggleHybridPaneForReader } from "../src/integration/reader-hybrid";
import {
  createWorkspaceView,
  type WorkspaceView,
} from "../src/ui/workspace-view";
import { XHTML_NS } from "../src/utils/dom";

describe("native Reader hybrid layout", function () {
  it("parses the layout mode with hybrid as the safe default", function () {
    assert.equal(parseReaderLayoutMode("classic"), "classic");
    assert.equal(parseReaderLayoutMode("hybrid"), "hybrid");
    assert.equal(parseReaderLayoutMode("unexpected"), "hybrid");
  });

  it("loads hybrid mode and the 50 percent split from preferences", function () {
    assert.equal(getReaderLayoutMode(), "hybrid");
    assert.equal(getReaderSplit(), 50);
  });

  it("clamps the translated pane to 25-75 percent", function () {
    assert.equal(clampReaderSplit(10), 25);
    assert.equal(clampReaderSplit(49.6), 50);
    assert.equal(clampReaderSplit(100), 75);
    assert.equal(clampReaderSplit("not-a-number"), 50);
  });

  it("converts between Zotero page numbers and internal indexes", function () {
    assert.equal(readerPageNumberToIndex(1), 0);
    assert.equal(readerPageNumberToIndex(27), 26);
    assert.isNull(readerPageNumberToIndex(0));
    assert.equal(readerPageIndexToNumber(26), 27);
    assert.isNull(readerPageIndexToNumber(-1));
  });

  it("normalizes whole-document and page-local scroll positions", function () {
    assert.equal(normalizedScrollRatio(200, 1200, 200), 0.2);
    assert.equal(normalizedScrollRatio(500, 200, 200), 0);
    assert.equal(normalizedPageScrollRatio(1250, 1000, 500, 250), 1);
    assert.equal(normalizedHorizontalRatio(45, 345, 45), 0.15);
  });

  it("cancels the previous selection request when a new one starts", function () {
    const session = new SelectionTranslationSession();
    const first = session.begin();
    const second = session.begin();
    assert.isTrue(first.cancelled);
    assert.isFalse(second.cancelled);
    session.finish(first);
    assert.isFalse(second.cancelled);
    session.cancel();
    assert.isTrue(second.cancelled);
  });

  it("validates selection length without silently truncating text", function () {
    assert.equal(validateSelection("   ", 10), "empty");
    assert.equal(validateSelection("short", 10), "ok");
    assert.equal(validateSelection("this is too long", 10), "too_long");
  });

  it("projects only the translated pane with external navigation", function () {
    (globalThis as unknown as { addon: unknown }).addon =
      Zotero[config.addonInstance];
    const doc = Zotero.getMainWindow().document;
    const host = doc.createElementNS(XHTML_NS, "div") as HTMLElement;
    host.style.cssText =
      "position:fixed;left:0;top:0;width:800px;height:600px;z-index:-1";
    doc.documentElement.append(host);
    let onlyTranslation = false;
    let synchronizedZoom = false;
    let translationPosition:
      | { verticalRatio: number; horizontalRatio: number }
      | undefined;
    const view = createWorkspaceView(host, 0, doc, {
      presentation: "translation-only",
      initialPageIndex: 2,
      externalPageNavigation: true,
      deferExtraction: true,
      totalPages: 13,
      onToggleNativeReader: () => {
        onlyTranslation = !onlyTranslation;
        return onlyTranslation;
      },
      onToggleSynchronizedZoom: () => {
        synchronizedZoom = !synchronizedZoom;
        return synchronizedZoom;
      },
      onTranslationScroll: (position) => {
        translationPosition = position;
      },
    });
    try {
      assert.equal(
        (host.querySelector(".dsat-ws-pane-source") as HTMLElement).style
          .display,
        "none",
      );
      assert.equal(
        (host.querySelector(".dsat-ws-page-input") as HTMLElement).style
          .display,
        "none",
      );
      for (const selector of [
        ".dsat-ws-fit",
        ".dsat-ws-translate",
        ".dsat-ws-edit",
        ".dsat-ws-translation-only",
        ".dsat-ws-auto-translate",
        ".dsat-ws-sync-zoom",
      ]) {
        assert.isNotNull(host.querySelector(`${selector} .dsat-ws-icon`));
      }
      const onlyButton = host.querySelector(
        ".dsat-ws-translation-only",
      ) as HTMLButtonElement;
      assert.notEqual(onlyButton.style.display, "none");
      const splitLabel = onlyButton.title;
      onlyButton.click();
      assert.isTrue(onlyTranslation);
      assert.notEqual(onlyButton.title, splitLabel);
      assert.equal(onlyButton.getAttribute("aria-pressed"), "true");
      const zoomButton = host.querySelector(
        ".dsat-ws-sync-zoom",
      ) as HTMLButtonElement;
      assert.notEqual(zoomButton.style.display, "none");
      zoomButton.click();
      assert.isTrue(synchronizedZoom);
      assert.equal(zoomButton.getAttribute("aria-pressed"), "true");
      assert.equal(
        (host.querySelectorAll(".dsat-ws-pane-body")[1] as HTMLElement).style
          .display,
        "",
      );
      assert.isNotNull(host.querySelector(".dsat-ws-message"));
      const target = host.querySelectorAll(
        ".dsat-ws-pane-body",
      )[1] as HTMLElement;
      const spacer = doc.createElementNS(XHTML_NS, "div") as HTMLElement;
      spacer.style.width = "1600px";
      spacer.style.height = "1600px";
      target.replaceChildren(spacer);
      target.scrollTop = 400;
      target.scrollLeft = 200;
      target.dispatchEvent(new doc.defaultView!.Event("scroll"));
      assert.isDefined(translationPosition);
      assert.isAbove(translationPosition!.verticalRatio, 0);
      assert.isAbove(translationPosition!.horizontalRatio, 0);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("loads the translation browser without a cross-compartment DOM error", async function () {
    this.timeout(10_000);
    const doc = Zotero.getMainWindow().document;
    const host = doc.createXULElement("box") as XUL.Element;
    const browser = doc.createXULElement("browser") as XUL.Element & {
      contentWindow?: Window;
    };
    host.setAttribute(
      "style",
      "position:fixed;left:0;top:0;width:800px;height:600px;z-index:-1",
    );
    browser.setAttribute("type", "content");
    const paneURL = `chrome://${config.addonRef}/content/reader-pane.html`;
    browser.setAttribute("src", paneURL);
    host.append(browser);
    doc.documentElement.append(host);
    let view: WorkspaceView | null = null;
    try {
      const deadline = Date.now() + 5000;
      while (
        browser.contentWindow?.location?.href !== paneURL &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const paneDocument = browser.contentWindow?.document;
      assert.equal(browser.contentWindow?.location?.href, paneURL);
      assert.isNotNull(paneDocument?.querySelector(".dsat-reader-pane-body"));
      view = createWorkspaceView(paneDocument!.body, 0, paneDocument!, {
        presentation: "translation-only",
        externalPageNavigation: true,
        deferExtraction: true,
        readerTheme: {
          background: "#2E3440",
          foreground: "#D8DEE9",
        },
      });
      assert.isNotNull(paneDocument!.querySelector(".dsat-workspace"));
      assert.equal(paneDocument!.documentElement.dataset.colorScheme, "dark");
    } finally {
      view?.destroy();
      host.remove();
    }
  });

  it("attaches and detaches a pane on an open native PDF Reader", async function () {
    const reader = Zotero.Reader._readers.find(
      (candidate) => candidate.type === "pdf" && !!candidate.tabID,
    );
    if (!reader) {
      this.skip();
    }
    const opened = await toggleHybridPaneForReader(reader);
    try {
      assert.isTrue(opened);
      const browser = reader._tabContainer.querySelector(
        `[id^="${config.addonRef}-reader-pane-"]`,
      ) as (Element & { contentWindow?: Window }) | null;
      assert.isNotNull(browser);
      assert.isNotNull(
        browser?.contentWindow?.document.querySelector(".dsat-workspace"),
      );
    } finally {
      if (opened) {
        await toggleHybridPaneForReader(reader);
      }
    }
  });
});
