// The page of the list's editor tab (src/editor.ts): the list as VS Code Elements' tree, and the panels (src/panels.ts)
// as another under it, drawn again from each set of rows the extension sends. A click, a key or a drag goes back to the extension as a message. A row's menu is VS Code's
// own, package.json's webview/context menu, which gets the row from the data-vscode-context on the row's element.
import "@vscode-elements/elements/dist/vscode-toolbar-button/index.js";
import "@vscode-elements/elements/dist/vscode-tree/index.js";
import "@vscode-elements/elements/dist/vscode-tree-item/index.js";
import type { VscodeTreeItem } from "@vscode-elements/elements/dist/vscode-tree-item/vscode-tree-item.js";
import { html, nothing, render } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import type { FromPage, RowRef, Shown } from "./editor.ts";
import type { PanelRow } from "./panels.ts";

declare function acquireVsCodeApi(): { postMessage(message: FromPage): void };
const vscode = acquireVsCodeApi();

let shown: Shown | undefined;

type RowContext = { webviewSection: "window" | "terminal" | "newWindow"; windowId?: string; pid?: number };
const contextOf = (item: Element | undefined): RowContext | undefined => {
  const json = item instanceof HTMLElement ? item.dataset.vscodeContext : undefined;
  return json ? JSON.parse(json) : undefined;
};
const refOf = (item: Element | undefined): RowRef | undefined => {
  const context = contextOf(item);
  return context?.windowId === undefined ? undefined : { windowId: context.windowId, pid: context.pid };
};
const send = (type: "open" | "newTerminal" | "killTerminal", row: RowRef) => vscode.postMessage({ type, row: { windowId: row.windowId, pid: row.pid } });

// The tree item a pointer event is on, and what's between: the item's arrow or a button on it.
function itemAt(event: Event): { item?: VscodeTreeItem; inside: HTMLElement[] } {
  const path = event.composedPath().filter((node): node is HTMLElement => node instanceof HTMLElement);
  const index = path.findIndex((node) => node.localName === "vscode-tree-item");
  return index === -1 ? { inside: [] } : { item: path[index] as VscodeTreeItem, inside: path.slice(0, index) };
}

// A row's action, as clicking its row in the tree runs. A panel's row, or one under it, opens its link.
function run(item: Element) {
  const row = refOf(item);
  const link = item instanceof HTMLElement ? item.dataset.link : undefined;
  if (row) send("open", row);
  else if (contextOf(item)?.webviewSection === "newWindow") vscode.postMessage({ type: "newWindow" });
  else if (link) vscode.postMessage({ type: "openLink", link });
}

// A click runs the row's action, except on a window's arrow, which opens or collapses the window, and on a row's
// button, which runs its own. The tree opens a window on a double click itself.
function clicked(event: MouseEvent) {
  const { item, inside } = itemAt(event);
  if (!item || inside.some((node) => node.localName === "vscode-toolbar-button")) return;
  if (inside.some((node) => node.part.contains("arrow-icon-container"))) item.open = !item.open;
  else run(item);
}

// Enter runs the focused row's action, as a click does, and leaves the window open or collapsed.
function pressed(event: KeyboardEvent) {
  const focused = document.activeElement;
  if (event.key !== "Enter" || focused?.localName !== "vscode-tree-item") return;
  event.stopPropagation(); // before the tree's own handler, which would open or collapse the window
  event.preventDefault();
  run(focused);
}

// A row's icon, label and description, in the tree item's slots.
const content = (row: { label: string; description?: string; icon?: string }, iconSlots: string[]) => html`
  ${iconSlots.map((slot) => html`<span slot=${slot} class="codicon codicon-${row.icon}"></span>`)}
  ${row.label}
  ${row.description ? html`<span slot="description">${row.description}</span>` : nothing}
`;

// A row with no tooltip gets an empty title, not none, so that a terminal's row doesn't show its window's folders.
function draw(shown: Shown) {
  render(
    html`<vscode-tree
      expand-mode="doubleClick"
      data-vscode-context=${JSON.stringify({ preventDefaultContextMenuItems: true })}
      @click=${{ handleEvent: clicked, capture: true }}
      @keydown=${{ handleEvent: pressed, capture: true }}
    >
      ${repeat(
        shown.windows,
        (window) => window.windowId,
        (window) => html`<vscode-tree-item
          class="window"
          draggable="true"
          ?branch=${window.terminals.length > 0}
          .open=${live(!window.collapsed)}
          title=${window.tooltip ?? ""}
          data-vscode-context=${JSON.stringify({ webviewSection: "window", windowId: window.windowId })}
        >
          ${content(window, ["icon-branch", "icon-branch-opened", "icon-leaf"])}
          <vscode-toolbar-button slot="actions" icon="add" label="New Terminal" @click=${() => send("newTerminal", window)}></vscode-toolbar-button>
          ${repeat(
            window.terminals,
            (terminal) => terminal.pid,
            (terminal) => html`<vscode-tree-item
              class="terminal"
              draggable="true"
              title=${terminal.tooltip ?? ""}
              data-vscode-context=${JSON.stringify({ webviewSection: "terminal", windowId: terminal.windowId, pid: terminal.pid })}
            >
              ${content(terminal, ["icon-leaf"])}
              <vscode-toolbar-button slot="actions" icon="trash" label="Kill Terminal" @click=${() => send("killTerminal", terminal)}></vscode-toolbar-button>
            </vscode-tree-item>`,
          )}
        </vscode-tree-item>`,
      )}
      <vscode-tree-item data-vscode-context=${JSON.stringify({ webviewSection: "newWindow" })}>
        ${content(shown.newWindow, ["icon-leaf"])}
      </vscode-tree-item>
    </vscode-tree>
    ${shown.panels.length === 0 ? nothing : drawPanels(shown.panels)}`,
    document.body,
  );
}

// A row under a panel, with the rows under it when it's a group. A group starts open, like a panel.
const drawPanelRow = (row: PanelRow): unknown =>
  row.children
    ? html`<vscode-tree-item branch ?open=${true} title=${row.tooltip ?? ""} data-link=${row.link ?? nothing}>
        ${content(row, row.icon ? ["icon-branch", "icon-branch-opened", "icon-leaf"] : [])} ${row.children.map(drawPanelRow)}
      </vscode-tree-item>`
    : html`<vscode-tree-item title=${row.tooltip ?? ""} data-link=${row.link ?? nothing}>${content(row, row.icon ? ["icon-leaf"] : [])}</vscode-tree-item>`;

// A panel starts open, and stays as the user leaves it: the page sets open only on the panel's first row.
const drawPanels = (panels: Shown["panels"]) => html`<vscode-tree
  class="panels"
  expand-mode="doubleClick"
  data-vscode-context=${JSON.stringify({ preventDefaultContextMenuItems: true })}
  @click=${{ handleEvent: clicked, capture: true }}
  @keydown=${{ handleEvent: pressed, capture: true }}
>
  ${panels.map(
    (panel, index) => html`<vscode-tree-item ?branch=${(panel.children ?? []).length > 0} ?open=${true} title=${panel.tooltip ?? ""} data-link=${panel.link ?? nothing}>
      ${content(panel, ["icon-branch", "icon-branch-opened", "icon-leaf"])}
      ${panel.refreshable
        ? html`<vscode-toolbar-button slot="actions" icon="refresh" label="Refresh" @click=${() => vscode.postMessage({ type: "refreshPanel", panel: index })}></vscode-toolbar-button>`
        : nothing}
      ${(panel.children ?? []).map(drawPanelRow)}
    </vscode-tree-item>`,
  )}
</vscode-tree>`;

// The tree opens and collapses a window itself, on a double click or an arrow key, and tells no one: a window whose
// row no longer matches the list is opened or collapsed in every window's list.
new MutationObserver((mutations) => {
  for (const { target } of mutations) {
    const context = contextOf(target as Element);
    const window = context?.webviewSection === "window" ? shown?.windows.find((each) => each.windowId === context.windowId) : undefined;
    const { open } = target as VscodeTreeItem;
    if (window && window.collapsed === open) vscode.postMessage({ type: "collapse", row: { windowId: window.windowId }, collapsed: !open });
  }
}).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] });

// A row dropped on another goes before it, as in the tree (src/list.ts), and one dropped below the list, or on the New
// Window row, goes at the end. The drag carries a type of its own, so that VS Code doesn't take it for files dropped
// into the editor.
const DRAGGED = "application/vnd.terminals-deck.row";
let dragged: RowRef | undefined;
let marked: Element | undefined;
function mark(item: Element | undefined) {
  marked?.classList.remove("drop-target");
  marked = item;
  item?.classList.add("drop-target");
}
document.addEventListener("dragstart", (event) => {
  dragged = refOf(itemAt(event).item);
  if (!dragged || !event.dataTransfer) return;
  event.dataTransfer.setData(DRAGGED, "");
  event.dataTransfer.effectAllowed = "move";
});
document.addEventListener("dragover", (event) => {
  if (!dragged) return;
  event.preventDefault();
  mark(itemAt(event).item);
});
document.addEventListener("drop", (event) => {
  if (!dragged) return;
  event.preventDefault();
  vscode.postMessage({ type: "drop", row: dragged, onto: refOf(itemAt(event).item) });
});
document.addEventListener("dragend", () => {
  dragged = undefined;
  mark(undefined);
});

addEventListener("message", (event: MessageEvent<Shown>) => {
  shown = event.data;
  draw(shown);
});
vscode.postMessage({ type: "ready" });
