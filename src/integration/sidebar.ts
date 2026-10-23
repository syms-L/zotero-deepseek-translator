/**
 * Toggles whichever Zotero sidebar belongs to the current main-window tab.
 * Kept outside the workspace view so the view does not depend on item-pane
 * registration or create an import cycle through the workspace manager.
 */
export function toggleZoteroSidebar(doc: Document): void {
  const win = doc.defaultView as unknown as DsatMainWindowLike | null;
  if (!win) {
    return;
  }
  if (win.Zotero_Tabs?.selectedType === "library") {
    win.ZoteroPane?.toggleItemPane();
    return;
  }
  win.ZoteroContextPane?.togglePane();
}
