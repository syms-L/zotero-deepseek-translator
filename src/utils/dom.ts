/**
 * Small DOM helpers.
 *
 * Zotero's main window is a XUL document, so `document.createElement("div")`
 * creates an element in the XUL namespace. Anything that must behave like a
 * normal HTML element (text wrapping, flexbox, `class` styling) has to be
 * created explicitly in the XHTML namespace - which is what this helper does.
 */

export const XHTML_NS = "http://www.w3.org/1999/xhtml";

export interface HtmlElementOptions {
  id?: string;
  className?: string;
  text?: string;
  attrs?: Record<string, string>;
}

export function createHtmlElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  options: HtmlElementOptions = {},
): HTMLElementTagNameMap[K] {
  const element = doc.createElementNS(
    XHTML_NS,
    tag,
  ) as unknown as HTMLElementTagNameMap[K];
  if (options.id) {
    element.id = options.id;
  }
  if (options.className) {
    element.setAttribute("class", options.className);
  }
  if (options.text !== undefined) {
    element.textContent = options.text;
  }
  if (options.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) {
      element.setAttribute(key, value);
    }
  }
  return element;
}

/**
 * Reads the dominant document from a window that may be a wrapper, keeping the
 * call sites free of wrapper-handling noise.
 */
export function getDocument(win: Window | null | undefined): Document | null {
  try {
    return win?.document ?? null;
  } catch {
    // A dead wrapper throws on property access.
    return null;
  }
}
