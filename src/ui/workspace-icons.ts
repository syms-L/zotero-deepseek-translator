export type WorkspaceIconName =
  | "auto"
  | "auto-active"
  | "edit"
  | "edit-active"
  | "export"
  | "fit"
  | "log"
  | "only"
  | "only-active"
  | "settings"
  | "stop"
  | "translate"
  | "zoom-sync"
  | "zoom-sync-active";

const ICONS: Record<WorkspaceIconName, string> = {
  fit: `
    <rect x="1.5" y="4.75" width="17" height="10.5" rx=".5"/>
    <path d="M3 10l3-3v2h8V7l3 3-3 3v-2H6v2z" fill="currentColor" stroke="none"/>
  `,
  export: `
    <path d="M10 3v9m0 0l-3.2-3.2M10 12l3.2-3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M4 13.5v2a1.5 1.5 0 001.5 1.5h9a1.5 1.5 0 001.5-1.5v-2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
  `,
  log: `
    <g transform="translate(0 3.28) scale(.10582)">
      <path d="M0 0h148v52H80v33H0z" fill="currentColor" stroke="none"/>
      <path d="M26 85h35L26 127z" fill="currentColor" stroke="none"/>
      <text x="106" y="99" fill="currentColor" stroke="none"
        textLength="82" lengthAdjust="spacingAndGlyphs"
        font-family="system-ui, sans-serif" font-size="45" font-weight="700">LOG</text>
    </g>
  `,
  settings: `
    <circle cx="10" cy="10" r="2.8"/>
    <path d="M10 2.6v2.1M10 15.3v2.1M2.6 10h2.1M15.3 10h2.1M4.8 4.8l1.5 1.5M13.7 13.7l1.5 1.5M15.2 4.8l-1.5 1.5M6.3 13.7l-1.5 1.5"/>
    <circle cx="10" cy="10" r="5.6"/>
  `,
  translate: `
    <text x="10" y="15" text-anchor="middle" fill="currentColor" stroke="none"
      font-family="'Microsoft YaHei', 'PingFang SC', sans-serif"
      font-size="13" font-weight="650">译</text>
  `,
  "zoom-sync": `
    <path d="M4 7a6 6 0 0 1 10.5-3.5L16 5"/>
    <path d="M16 2.4V5h-2.6M16 13a6 6 0 0 1-10.5 3.5L4 15"/>
    <path d="M4 17.6V15h2.6"/>
    <path d="M10 7v6M7 10h6"/>
  `,
  "zoom-sync-active": `
    <path d="M4 7a6 6 0 0 1 10.5-3.5L16 5"/>
    <path d="M16 2.4V5h-2.6M16 13a6 6 0 0 1-10.5 3.5L4 15"/>
    <path d="M4 17.6V15h2.6"/>
    <path d="M10 7v6M7 10h6"/>
    <circle cx="10" cy="10" r="1.45" fill="currentColor" stroke="none"/>
  `,
  stop: `
    <rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>
  `,
  edit: `
    <path d="M3 16l1-4.2L13.3 2.5l4.2 4.2L8.2 16z"/>
    <path d="M11.8 4l4.2 4.2M4 12l4.2 4.2"/>
  `,
  "edit-active": `
    <path d="M2.5 16.5l1.2-4.8L13.2 2.2l4.6 4.6L8.3 16.3z" fill="currentColor" fill-opacity=".22"/>
    <path d="M9.8 14.8l1.5 1.5 5-5"/>
  `,
  only: `
    <rect x="3" y="3" width="14" height="14" rx="2"/>
    <path d="M10 3v14"/>
  `,
  "only-active": `
    <rect x="5" y="3" width="10" height="14" rx="2" fill="currentColor" fill-opacity=".18"/>
    <path d="M1.8 10h4.6M4.4 8l-2 2 2 2M18.2 10h-4.6M15.6 8l2 2-2 2"/>
  `,
  auto: `
    <text x="10" y="12.6" text-anchor="middle" fill="currentColor" stroke="none"
      font-family="system-ui, sans-serif" font-size="7.5" font-weight="700"
      letter-spacing="-.15">AUTO</text>
  `,
  "auto-active": `
    <text x="10" y="12.6" text-anchor="middle" fill="currentColor" stroke="none"
      font-family="system-ui, sans-serif" font-size="7.5" font-weight="700"
      letter-spacing="-.15">AUTO</text>
  `,
};

export function setWorkspaceIcon(
  button: HTMLButtonElement,
  icon: WorkspaceIconName,
  label: string,
  pressed?: boolean,
): void {
  button.replaceChildren();
  const doc = button.ownerDocument!;
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("dsat-ws-icon", `dsat-ws-icon-${icon}`);
  svg.innerHTML = ICONS[icon];
  button.append(svg);
  button.title = label;
  button.setAttribute("aria-label", label);
  button.classList.toggle("dsat-ws-icon-button-active", pressed === true);
  if (pressed === undefined) {
    button.removeAttribute("aria-pressed");
  } else {
    button.setAttribute("aria-pressed", String(pressed));
  }
}
