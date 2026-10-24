/**
 * Hand-written declarations for the Zotero **internal** APIs this plugin uses.
 *
 * These are deliberately NOT added to the generated typings and are not part of
 * zotero-types' sandbox entry, because they are not official plugin APIs. They
 * live here so that the call sites stay typed and so that a Zotero change shows
 * up as a compile error in exactly one place.
 *
 * Background and risk assessment: docs/api-compatibility.md, section 4.
 */

/**
 * The subset of `Zotero_Tabs` (a main-window global, defined in
 * `chrome/content/zotero/tabs.js`) that the workspace host relies on.
 */
interface DsatTabsApi {
  readonly selectedID: string;
  readonly selectedType: string;

  add(options: {
    id?: string;
    type: string;
    data?: Record<string, unknown>;
    title?: string;
    index?: number;
    select?: boolean;
    onClose?: () => void;
    preventJumpback?: boolean;
  }): { id: string; container: Element };

  close(ids: string | string[]): void;
  select(
    id: string,
    reopening?: boolean,
    options?: Record<string, unknown>,
  ): void;

  getTabInfo(tabID?: string): {
    type: string;
    title: string;
    data?: {
      itemID?: number;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };

  /**
   * Per-tab-content-type hook table. Zotero looks hooks up by the *first*
   * `-`-separated segment of a tab's type, and falls back to a no-op for
   * unknown actions - except `restoreState`, whose result is destructured and
   * therefore must return an object.
   */
  tabHooks: Record<string, Record<string, (...args: unknown[]) => unknown>>;
}

/** A main window that exposes the internal tab API. */
interface DsatMainWindowLike {
  Zotero_Tabs?: DsatTabsApi;
  ZoteroPane?: {
    getSelectedItems(): Zotero.Item[];
    toggleItemPane(): void;
    itemPane?: {
      scrollToPane(paneID: string, behavior?: string): Promise<void>;
    };
  };
  ZoteroContextPane?: {
    readonly collapsed: boolean;
    readonly sidenav?: {
      container?: {
        scrollToPane(paneID: string, behavior?: string): Promise<void>;
      } | null;
    };
    togglePane(): void;
  };
  document?: Document;
}

/**
 * Subset of `Zotero.Attachments` used by the development harness.
 * zotero-types does not declare this object at all.
 */
interface DsatAttachmentsApi {
  importFromFile(options: {
    file: string;
    libraryID?: number;
    parentItemID?: number;
    title?: string;
    collections?: number[];
  }): Promise<Zotero.Item>;
}
