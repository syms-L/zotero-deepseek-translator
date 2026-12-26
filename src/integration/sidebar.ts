import { config } from "../../package.json";

/**
 * Opens whichever Zotero sidebar belongs to the current main-window tab and
 * navigates it to this plugin's section.
 * Kept outside the workspace view so the view does not depend on item-pane
 * registration or create an import cycle through the workspace manager.
 */
export async function showZoteroSidebar(doc: Document): Promise<boolean> {
  const win = doc.defaultView as unknown as DsatMainWindowLike | null;
  if (!win) {
    return false;
  }
  const paneID = CSS.escape(`${config.addonID}-${config.addonRef}-item-pane`);
  const hasVisibleSection = (id: string): boolean => {
    const sidenav = doc.getElementById(id);
    if (!sidenav) {
      return false;
    }
    const buttons = sidenav.querySelectorAll(
      ".btn[data-pane]",
    ) as NodeListOf<HTMLElement>;
    let visible = false;
    buttons.forEach((button: Element) => {
      const element = button as HTMLElement;
      if (
        element.dataset.pane === paneID &&
        !(element.closest(".pin-wrapper") as HTMLElement | null)?.hidden
      ) {
        visible = true;
      }
    });
    return visible;
  };
  if (win.Zotero_Tabs?.selectedType === "library") {
    const itemPane = win.ZoteroPane?.itemPane;
    if (!itemPane || !hasVisibleSection("zotero-view-item-sidenav")) {
      return false;
    }
    await itemPane.scrollToPane(paneID, "instant");
    return true;
  }
  const contextPane = win.ZoteroContextPane;
  const container = contextPane?.sidenav?.container;
  if (
    !contextPane ||
    !container ||
    !hasVisibleSection("zotero-context-pane-sidenav")
  ) {
    return false;
  }
  if (contextPane.collapsed) {
    contextPane.togglePane();
  }
  await container.scrollToPane(paneID, "instant");
  return true;
}
