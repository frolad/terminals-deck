// The list in an editor tab, which can have a window of its own: the tab's "Move into New Window" moves it to one, and
// this extension's "Open in New Window" opens it in one. VS Code moves editors between windows, never views. The tab is
// a webview. Its page, src/webview.ts, draws the rows it is sent, with the panels under them (src/panels.ts), and sends
// back what the user did to a row, which runs the views' own commands. VS Code reopens the tab after a reload or a
// restart, as it does other editors.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { display, type windowList } from "./list.ts";
import { panelRows, type panelRunner, type PanelRow } from "./panels.ts";

const VIEW_TYPE = "terminalsDeck.list";

// A window's row, or its terminal's, as the page names it.
export type RowRef = { windowId: string; pid?: number };
export type ShownRow = RowRef & ReturnType<typeof display>;
// What the page shows: the windows with their terminals, the row that opens a new window, and the panels, each with the
// rows under it.
export type Shown = {
  windows: (ShownRow & { collapsed: boolean; terminals: ShownRow[] })[];
  newWindow: ReturnType<typeof display>;
  panels: (PanelRow & { refreshable: boolean })[];
};
// What the page sends: that it's ready for the rows, and what the user did.
export type FromPage =
  | { type: "ready" }
  | { type: "newWindow" }
  | { type: "open" | "newTerminal" | "killTerminal"; row: RowRef }
  | { type: "collapse"; row: RowRef; collapsed: boolean }
  | { type: "drop"; row: RowRef; onto?: RowRef }
  | { type: "openLink"; link: string }
  | { type: "refreshPanel"; panel: number };

export function listEditor(context: vscode.ExtensionContext, list: ReturnType<typeof windowList>, panels: ReturnType<typeof panelRunner>) {
  const dist = vscode.Uri.joinPath(context.extensionUri, "dist");
  const options = { enableScripts: true, localResourceRoots: [dist] };
  let panel: vscode.WebviewPanel | undefined;

  const rows = (): Shown => ({
    windows: list.windows().map((window) => ({
      windowId: window.id,
      collapsed: list.collapsed(window.key),
      ...display({ kind: "window", window }),
      terminals: window.terminals.map((terminal) => ({ windowId: window.id, pid: terminal.pid, ...display({ kind: "terminal", window, terminal }) })),
    })),
    newWindow: display({ kind: "newWindow" }),
    panels: panels.panels().map((panel) => ({ ...panelRows(panel), refreshable: panel.setting.command !== undefined })),
  });

  // What the user did to a row, once the list has the row: its window or terminal may have closed meanwhile.
  function received(message: Exclude<FromPage, { type: "ready" }>) {
    if (message.type === "newWindow") return vscode.commands.executeCommand("terminalsDeck.newWindow");
    if (message.type === "openLink") return vscode.commands.executeCommand("terminalsDeck.openPanelLink", message.link);
    if (message.type === "refreshPanel") return vscode.commands.executeCommand("terminalsDeck.refreshPanel", message.panel);
    const row = list.row(message.row.windowId, message.row.pid);
    if (!row) return;
    switch (message.type) {
      case "open":
        return vscode.commands.executeCommand("terminalsDeck.act", row, row.kind === "window" ? "focus" : "terminal");
      case "newTerminal":
      case "killTerminal":
        return vscode.commands.executeCommand(`terminalsDeck.${message.type}`, row);
      case "collapse":
        return list.setCollapsed(row.window.key, message.collapsed);
      case "drop": {
        const onto = message.onto && list.row(message.onto.windowId, message.onto.pid);
        if (!message.onto || onto) return list.drop(row, onto);
      }
    }
  }

  // The page reloads each time the tab is shown again, and then asks for the rows.
  function open(opened: vscode.WebviewPanel) {
    panel = opened;
    const { webview } = opened;
    webview.options = options;
    webview.html = page(webview, dist);
    const subscriptions = [
      list.onDidChange(() => webview.postMessage(rows())),
      panels.onDidChange(() => webview.postMessage(rows())),
      webview.onDidReceiveMessage((message: FromPage) => {
        if (message.type !== "ready") return received(message);
        webview.postMessage(rows());
        list.refresh();
      }),
    ];
    opened.onDidDispose(() => {
      subscriptions.forEach((subscription) => subscription.dispose());
      if (panel === opened) panel = undefined;
    });
  }

  const create = (column = vscode.ViewColumn.Active) => open(vscode.window.createWebviewPanel(VIEW_TYPE, "Terminals Deck", column, options));

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, { deserializeWebviewPanel: async (restored) => open(restored) }),
    vscode.commands.registerCommand("terminalsDeck.openInEditor", () => (panel ? panel.reveal() : create())),
    // The tab, shown where it is, which brings its window forward, or else opened in a new, empty window. The tab isn't
    // moved there: VS Code moves the active editor, which the tab becomes only a moment after it's shown.
    vscode.commands.registerCommand("terminalsDeck.openInNewWindow", async () => {
      if (panel) return panel.reveal();
      await vscode.commands.executeCommand("workbench.action.newEmptyEditorWindow");
      // The new window's editor group, which comes last. VS Code tells the extension of a new group as it adds it, so
      // before the command is done; it makes the group the active one only once the window has focus, later.
      const group = vscode.window.tabGroups.all.at(-1);
      create(group?.tabs.length === 0 ? group.viewColumn : vscode.ViewColumn.Active);
    }),
  );
  return { visible: () => panel?.visible ?? false };
}

// The page runs only its own script, and loads only the extension's files. VS Code gives a webview's page the theme's
// colors and fonts as CSS variables, which VS Code Elements draws with.
function page(webview: vscode.Webview, dist: vscode.Uri): string {
  const nonce = randomBytes(16).toString("base64");
  const file = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, name));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" id="vscode-codicon-stylesheet" href="${file("codicon.css")}">
  <style nonce="${nonce}">
    html, body { height: 100%; }
    /* The list looks like the Explorer, except a window's icon and name, in the activity bar's icon color. VS Code
       Elements draws a row's text, and a window's icon, in --vscode-foreground: setting that instead of the color
       keeps the hover and selection colors. */
    body {
      box-sizing: border-box;
      padding: 8px 0 0;
      background-color: var(--vscode-sideBar-background);
      --vscode-foreground: var(--vscode-sideBar-foreground);
    }
    vscode-tree-item.window { --vscode-foreground: var(--vscode-activityBar-inactiveForeground); }
    vscode-tree-item.window > :is(vscode-tree-item, vscode-toolbar-button) { --vscode-foreground: var(--vscode-sideBar-foreground); }
    vscode-tree-item.window > [slot="description"] { color: var(--vscode-sideBar-foreground); }
    vscode-tree-item.terminal > .codicon { color: var(--vscode-icon-foreground); }
    /* As VS Code Elements' own icon element: a block, which the row centers. Inline, it sat 3px high. */
    vscode-tree-item > .codicon[slot] { display: block; }
    vscode-tree-item.drop-target::part(wrapper) { background-color: var(--vscode-list-dropBackground); }
    /* The panels, under the list, with the line the side bar draws between its sections. */
    vscode-tree.panels { margin-top: 8px; padding-top: 4px; border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border)); }
  </style>
</head>
<body>
  <script nonce="${nonce}" src="${file("webview.js")}"></script>
</body>
</html>`;
}
