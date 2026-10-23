import { config } from "../../package.json";
import { logger } from "../core/logger";

/**
 * Workspace host: shows a translation workspace as a main-window tab.
 *
 * Implemented on top of `Zotero_Tabs`, which is an **internal** main-window
 * global rather than a documented plugin API (see docs/api-compatibility.md §4).
 * Everything internal is confined to this file so that the fallback hosts
 * described in docs/architecture.md (decision D1) can replace it without
 * touching the workspace logic.
 *
 * Two internal details that are easy to get wrong, both verified in the Zotero
 * 10 sources:
 *
 *  1. `parseTabType()` splits a tab type on the *first* `-`, and hooks are
 *     looked up by that first segment. A type such as "deepseek-translator"
 *     would therefore be looked up as "deepseek". The type below deliberately
 *     contains no hyphen.
 *  2. `restoreState()` does `let { itemID } = await hook(...)`. For a type with
 *     no `restoreState` hook the fallback resolves to `undefined` and Zotero
 *     throws while restoring a session that contained our tab. We therefore
 *     register a minimal `restoreState` hook whose only job is to return a
 *     well-formed result and keep the tab out of the restored session.
 */

const MODULE = "workspace-host";

/** Tab type. Must not contain "-" (see the class comment). */
const TAB_TYPE = "deepseektranslator";
const TAB_ID_PREFIX = `${config.addonRef}-ws-`;

export interface WorkspaceHost {
  readonly kind: string;
  isAvailable(): boolean;
  /** Opens a tab and returns the element the view should render into. */
  open(
    attachmentID: number,
    title: string,
    onClose: () => void,
  ): Element | null;
  /** Brings an existing workspace tab to the front. */
  focus(attachmentID: number): boolean;
  close(attachmentID: number): void;
  closeAll(): void;
  listAttachmentIDs(): number[];
}

function getTabsApi(): DsatTabsApi | null {
  const win = Zotero.getMainWindow() as unknown as DsatMainWindowLike | null;
  return win?.Zotero_Tabs ?? null;
}

function tabID(attachmentID: number): string {
  return `${TAB_ID_PREFIX}${attachmentID}`;
}

function attachmentIDFromTabID(id: string): number | null {
  if (!id.startsWith(TAB_ID_PREFIX)) {
    return null;
  }
  const parsed = Number.parseInt(id.slice(TAB_ID_PREFIX.length), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

class ZoteroTabsWorkspaceHost implements WorkspaceHost {
  readonly kind = "zotero-tabs";

  private hooksInstalled = false;

  isAvailable(): boolean {
    return !!getTabsApi();
  }

  /**
   * Installs the minimal hook Zotero's session restore needs. Safe to call on
   * every startup; it never overwrites a hook that is already present.
   */
  installHooks(): boolean {
    const tabs = getTabsApi();
    if (!tabs?.tabHooks) {
      logger.warn(MODULE, "Zotero_Tabs.tabHooks not available");
      return false;
    }
    tabs.tabHooks.restoreState ??= {};
    if (!tabs.tabHooks.restoreState[TAB_TYPE]) {
      tabs.tabHooks.restoreState[TAB_TYPE] = async () => ({ itemID: null });
      logger.info(
        MODULE,
        `installed restoreState hook for tab type "${TAB_TYPE}"`,
      );
    }
    tabs.tabHooks.getTitle ??= {};
    tabs.tabHooks.getTitle[TAB_TYPE] = (tab) => {
      const itemID = (tab as DsatWorkspaceTab | undefined)?.data?.itemID;
      if (typeof itemID !== "number") {
        return "";
      }
      const attachment = Zotero.Items.get(itemID);
      return attachment ? buildWorkspaceTabTitle(attachment) : "";
    };
    this.hooksInstalled = true;
    return true;
  }

  open(
    attachmentID: number,
    title: string,
    onClose: () => void,
  ): Element | null {
    const tabs = getTabsApi();
    if (!tabs) {
      logger.error(MODULE, "Zotero_Tabs is not reachable in this window");
      return null;
    }
    if (!this.hooksInstalled) {
      this.installHooks();
    }

    const id = tabID(attachmentID);
    try {
      const { container } = tabs.add({
        id,
        type: TAB_TYPE,
        title,
        // A real itemID keeps Zotero's tab icon lookup and the tab context menu
        // working; both read `tab.data.itemID`.
        data: { itemID: attachmentID },
        select: true,
        onClose,
      });
      logger.info(
        MODULE,
        `opened workspace tab ${id} for attachment ${attachmentID}`,
      );
      return container;
    } catch (error) {
      logger.error(
        MODULE,
        `failed to open workspace tab for attachment ${attachmentID}`,
        error,
      );
      return null;
    }
  }

  focus(attachmentID: number): boolean {
    const tabs = getTabsApi();
    if (!tabs) {
      return false;
    }
    const id = tabID(attachmentID);
    if (!this.listTabIDs().includes(id)) {
      return false;
    }
    tabs.select(id);
    logger.info(MODULE, `focused existing workspace tab ${id}`);
    return true;
  }

  close(attachmentID: number): void {
    const tabs = getTabsApi();
    if (!tabs) {
      return;
    }
    tabs.close(tabID(attachmentID));
  }

  closeAll(): void {
    const ids = this.listTabIDs();
    if (!ids.length) {
      return;
    }
    const tabs = getTabsApi();
    if (!tabs) {
      return;
    }
    logger.info(MODULE, `closing ${ids.length} workspace tab(s) on shutdown`);
    tabs.close(ids);
  }

  listAttachmentIDs(): number[] {
    return this.listTabIDs()
      .map(attachmentIDFromTabID)
      .filter((id): id is number => id !== null);
  }

  private listTabIDs(): string[] {
    const deck = getTabsDeck();
    if (!deck) {
      return [];
    }
    return Array.from(deck.children)
      .map((child) => child.id)
      .filter((id) => id.startsWith(TAB_ID_PREFIX));
  }
}

/**
 * A whale marks a translation workspace; the readable part is the paper title,
 * not the often-generic "Full Text PDF" attachment title.
 */
export function buildWorkspaceTabTitle(attachment: Zotero.Item): string {
  const paperTitle = attachment.parentItem?.getField("title");
  const attachmentTitle = attachment.getField("title");
  const title =
    typeof paperTitle === "string" && paperTitle.trim()
      ? paperTitle.trim()
      : typeof attachmentTitle === "string" && attachmentTitle.trim()
        ? attachmentTitle.trim()
        : `PDF ${attachment.id}`;
  return `🐋${title.replace(/\p{Cc}/gu, "")}`;
}

/**
 * `Zotero_Tabs` exposes no "does this tab exist" query, so the tab deck is used
 * as the source of truth. Zotero creates one `tab-content` element per tab and
 * gives it the tab id.
 */
function getTabsDeck(): Element | null {
  const win = Zotero.getMainWindow() as unknown as DsatMainWindowLike | null;
  return win?.document?.getElementById("tabs-deck") ?? null;
}

interface DsatWorkspaceTab {
  data?: {
    itemID?: number;
  };
}

const host = new ZoteroTabsWorkspaceHost();

export function getWorkspaceHost(): WorkspaceHost {
  return host;
}

/** Called once from the plugin startup path. */
export function initWorkspaceHost(): boolean {
  if (!host.isAvailable()) {
    logger.error(
      MODULE,
      "no workspace host available; the translation workspace cannot be opened",
    );
    return false;
  }
  return host.installHooks();
}
