import { assert } from "chai";
import { config } from "../package.json";
import { createWorkspaceView } from "../src/ui/workspace-view";
import type { WorkspaceView } from "../src/ui/workspace-view";
import { XHTML_NS } from "../src/utils/dom";

describe("workspace input", function () {
  let host: HTMLElement;
  let view: WorkspaceView;

  beforeEach(function () {
    // The unit bundle has its own global scope; locale helpers read the add-on
    // instance from this conventional global name.
    (globalThis as unknown as { addon: unknown }).addon =
      Zotero[config.addonInstance];
    const doc = Zotero.getMainWindow().document;
    host = doc.createElementNS(XHTML_NS, "div") as HTMLElement;
    host.style.cssText =
      "position:fixed;left:0;top:0;width:800px;height:600px;z-index:-1";
    doc.documentElement.append(host);
    view = createWorkspaceView(host, 0, doc);
  });

  afterEach(function () {
    view.destroy();
    host.remove();
  });

  it("handles Ctrl+wheel in either pane without a global WheelEvent", function () {
    const doc = Zotero.getMainWindow().document;
    const wheel = new doc.defaultView!.WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: 120,
    });
    host.querySelector(".dsat-ws-pane-body-pdf")!.dispatchEvent(wheel);
    assert.isTrue(wheel.defaultPrevented);

    const targetWheel = new doc.defaultView!.WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaMode: 2,
      deltaY: 1,
    });
    host.querySelectorAll(".dsat-ws-pane-body")[1].dispatchEvent(targetWheel);
    assert.isTrue(targetWheel.defaultPrevented);
  });

  it("handles arrow keys before a bubbling key handler can consume them", function () {
    const doc = Zotero.getMainWindow().document;
    const root = host.querySelector(".dsat-workspace") as HTMLElement;
    root.dispatchEvent(new doc.defaultView!.MouseEvent("mouseenter"));
    const consume = (event: Event): void => event.stopPropagation();
    doc.addEventListener("keydown", consume);
    const key = new doc.defaultView!.KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "ArrowDown",
    });
    host.querySelector(".dsat-ws-pane-body-pdf")!.dispatchEvent(key);
    doc.removeEventListener("keydown", consume);
    assert.isTrue(key.defaultPrevented);
  });

  it("leaves arrow keys alone in toolbar controls", function () {
    const doc = Zotero.getMainWindow().document;
    const root = host.querySelector(".dsat-workspace") as HTMLElement;
    root.dispatchEvent(new doc.defaultView!.MouseEvent("mouseenter"));
    const key = new doc.defaultView!.KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "ArrowDown",
    });
    host.querySelector(".dsat-ws-page-input")!.dispatchEvent(key);
    assert.isFalse(key.defaultPrevented);
  });
});
