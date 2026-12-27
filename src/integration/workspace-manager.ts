import { releaseAllDocuments, releaseDocument } from "../adapters/pdf-renderer";
import { clearDocuments, getDocument } from "../core/document-service";
import { logger } from "../core/logger";
import { getReaderLayoutMode } from "../core/reader-layout";
import { isPluginEnabled } from "../core/settings";
import { createWorkspaceView } from "../ui/workspace-view";
import type { WorkspaceView } from "../ui/workspace-view";
import {
  closeAllHybridWorkspaces,
  closeHybridWorkspace,
  closeHybridWorkspacesForWindow,
  hasHybridWorkspace,
  openHybridWorkspace,
} from "./reader-hybrid";
import {
  buildWorkspaceTabTitle,
  getWorkspaceHost,
  initWorkspaceHost,
} from "./tabs-host";

/**
 * Ties the workspace host (where a workspace is shown) to the workspace view
 * (what is shown) and keeps exactly one workspace per PDF attachment.
 *
 * Lifecycle policy for stage 2, and the reason it is written down here:
 * closing a workspace only tears down the view. Extracted pages stay in the
 * document service, so reopening is instant and no work is repeated. Persistent
 * caches arrive in stage 4, at which point "closing the workspace" and "stopping
 * background work" become configurable and independent - which is why the
 * document service, not this module, owns the data.
 */

const MODULE = "workspace";

const views = new Map<number, WorkspaceView>();

export function initializeWorkspaces(): boolean {
  return initWorkspaceHost();
}

/** Opens the configured reader layout, or focuses the existing one. */
export async function openWorkspace(attachmentID: number): Promise<boolean> {
  if (!isPluginEnabled()) {
    logger.info(MODULE, "plugin is disabled; refusing to open workspace");
    return false;
  }
  if (getReaderLayoutMode() === "classic") {
    return openClassicWorkspace(attachmentID);
  }

  const opened = await openHybridWorkspace(attachmentID);
  if (opened) {
    return true;
  }
  logger.warn(
    MODULE,
    `hybrid Reader unavailable for ${attachmentID}; opening the classic workspace`,
  );
  return openClassicWorkspace(attachmentID);
}

function openClassicWorkspace(attachmentID: number): boolean {
  const host = getWorkspaceHost();
  if (!host.isAvailable()) {
    logger.error(MODULE, "workspace host is unavailable");
    return false;
  }

  // Requirement: clicking the entry again must activate the existing workspace,
  // and each PDF attachment gets exactly one.
  if (views.has(attachmentID) && host.focus(attachmentID)) {
    logger.info(MODULE, `reused workspace for attachment ${attachmentID}`);
    return true;
  }

  const attachment = Zotero.Items.get(attachmentID);
  if (!attachment || !attachment.isPDFAttachment()) {
    logger.warn(MODULE, `item ${attachmentID} is not a PDF attachment`);
    return false;
  }

  const doc = Zotero.getMainWindow()?.document;
  if (!doc) {
    logger.error(MODULE, "no main window document available");
    return false;
  }

  const container = host.open(
    attachmentID,
    buildWorkspaceTabTitle(attachment),
    () => {
      releaseWorkspace(attachmentID);
    },
  );
  if (!container) {
    return false;
  }

  views.set(attachmentID, createWorkspaceView(container, attachmentID, doc));
  return true;
}

export function hasOpenWorkspace(attachmentID: number): boolean {
  return hasHybridWorkspace(attachmentID) || views.has(attachmentID);
}

/** True once extracted pages are available for this attachment. */
export function isDocumentReady(attachmentID: number): boolean {
  return !!getDocument(attachmentID);
}

/**
 * Closes the workspace tab for an attachment. The extracted document is kept
 * on purpose so that reopening does not re-extract.
 */
export function closeWorkspace(attachmentID: number): void {
  closeHybridWorkspace(attachmentID);
  if (views.has(attachmentID)) {
    getWorkspaceHost().close(attachmentID);
    releaseWorkspace(attachmentID);
  }
}

export function closeWorkspaceForWindow(win: Window): void {
  closeHybridWorkspacesForWindow(win);
}

/** Called from the plugin shutdown path. */
export function closeAllWorkspaces(): void {
  closeAllHybridWorkspaces();
  for (const attachmentID of [...views.keys()]) {
    destroyView(attachmentID);
  }
  getWorkspaceHost().closeAll();
  // Extracted text and the pdf.js documents live in memory only; drop both.
  clearDocuments();
  releaseAllDocuments();
}

/**
 * Tears the view down and frees the pdf.js document behind it.
 *
 * The document is a parsed copy of the whole file held in memory, and it was
 * kept for the life of the session - one per PDF ever opened in the workspace.
 * That cost is paid by every Zotero window in the same process, including the
 * native reader loading its own copy of a PDF. The extracted text (much
 * smaller, and what makes reopening instant) is still kept in the document
 * service; only the renderer's copy is released, and it is opened again on
 * demand.
 */
function releaseWorkspace(attachmentID: number): void {
  destroyView(attachmentID);
  releaseDocument(attachmentID);
}

function destroyView(attachmentID: number): void {
  const view = views.get(attachmentID);
  if (!view) {
    return;
  }
  views.delete(attachmentID);
  view.destroy();
}
