// Terminals Deck. Its view, in VS Code's side bar, lists every VS Code window with its terminals, and so can an editor
// tab (src/editor.ts), which VS Code can move to a window of its own. VS Code shows an extension only its own window's
// terminals, so each window keeps its part of the list in a folder every window reaches (src/windows.ts), and acts in
// another window by opening a link to it, vscode://<this extension's id>/<action>?windowId=<id>: VS Code put the
// window's id in the link it gave that window, routes the link to the window by it, and brings the window forward once
// the link is handled. When the terminalsDeck.reportUrl setting holds a URL, each window also posts there, every 5
// seconds, its link, its folders, whether it is a workspace, and its terminals' shells, for another app to list and
// reach the windows. Under the list, panels show what programs of the user's print, such as unread messages
// (src/panels.ts).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { findTranscript, readAgentShells, readSessionTitle } from "./claude.ts";
import { listEditor, type RowRef } from "./editor.ts";
import { display, windowList, type Item } from "./list.ts";
import { panelBadge, panelRows, panelRunner, panelSettings, type PanelRow } from "./panels.ts";
import { allTicks, readProcesses, treeUse, type ProcessUse } from "./processes.ts";
import { actionLink, sharedWindows } from "./windows.ts";

// The folder the windows share, under Windows' local app data.
const SHARED_FOLDER = "terminals-deck";
// Claude Code keeps a file per running session here, and each session's transcript in its project's folder here.
const CLAUDE_SESSIONS_DIR = join(homedir(), ".claude", "sessions");
const CLAUDE_PROJECTS_DIR = join(homedir(), ".claude", "projects");

// What a link can ask of the window. Bringing it forward takes nothing more than handling the link.
const actions: Record<string, (query: URLSearchParams) => void | Promise<void>> = {
  focus: () => undefined,
  terminal: async (query) => (await terminalOf(query))?.show(),
  // As VS Code's Kill Terminal, but without the confirmation terminal.integrated.confirmOnKill can ask for, which by
  // default it doesn't for a terminal in the panel.
  killTerminal: async (query) => (await terminalOf(query))?.dispose(),
  // VS Code renames only its active terminal, so the terminal is shown first, as clicking its row shows it.
  renameTerminal: async (query) => {
    const [terminal, name] = [await terminalOf(query), query.get("name")];
    if (!terminal || !name || !(await activated(terminal))) return;
    await vscode.commands.executeCommand("workbench.action.terminal.renameWithArg", { name });
    renamed.fire();
  },
  // A terminal as VS Code's + button opens one. Run from the list's own window, which has no panel, VS Code would open it
  // as an editor in that window, so it goes to the panel, unless the user's terminals open as editors.
  newTerminal: async () => {
    const asEditor = vscode.workspace.getConfiguration("terminal.integrated").get("defaultLocation") === "editor";
    await vscode.commands.executeCommand("workbench.action.terminal.new", asEditor ? undefined : { location: vscode.TerminalLocation.Panel });
  },
};

// A new, empty window of the same kind as this one: in this window's WSL distro, or else on this computer, as File >
// New Window opens one, which from a window in WSL opens one outside it.
async function newWindow(): Promise<void> {
  const distro = process.env.WSL_DISTRO_NAME;
  if (distro) await vscode.commands.executeCommand("vscode.newWindow", { remoteAuthority: `wsl+${distro}` });
  else await vscode.commands.executeCommand("workbench.action.newWindow");
}

// VS Code tells an extension of no terminal's new name, so a rename here is reported at once; one in VS Code's own
// terminal list shows with the next report.
const renamed = new vscode.EventEmitter<void>();

// Shows the terminal, and waits until VS Code has made it the active one, which it does a moment later; false when it
// closed first, or VS Code hasn't made it active within 2 seconds.
function activated(terminal: vscode.Terminal): Promise<boolean> {
  if (vscode.window.activeTerminal === terminal) return Promise.resolve(true);
  return new Promise((resolve) => {
    const listeners = [
      vscode.window.onDidChangeActiveTerminal((active) => active === terminal && done(true)),
      vscode.window.onDidCloseTerminal((closed) => closed === terminal && done(false)),
    ];
    const timer = setTimeout(() => done(false), 2_000);
    const done = (shown: boolean) => {
      clearTimeout(timer);
      listeners.forEach((listener) => listener.dispose());
      resolve(shown);
    };
    terminal.show(true);
  });
}

// This window's terminals with their shells, leaving out a terminal whose shell hasn't started yet.
async function shellTerminals(): Promise<{ terminal: vscode.Terminal; pid: number }[]> {
  const terminals = await Promise.all(vscode.window.terminals.map(async (terminal) => ({ terminal, pid: await terminal.processId })));
  return terminals.filter((each): each is { terminal: vscode.Terminal; pid: number } => each.pid !== undefined);
}

// The terminal whose shell is the link's pid.
async function terminalOf(query: URLSearchParams): Promise<vscode.Terminal | undefined> {
  const pid = Number(query.get("pid"));
  return (await shellTerminals()).find((each) => each.pid === pid)?.terminal;
}

// A Claude session's name, as Claude Code shows it: the one the user gave it, else the one Claude made up, from its
// transcript. A transcript, once found, stays where it is.
const transcripts = new Map<string, string>();
function sessionTitle(id: string): string | undefined {
  const transcript = transcripts.get(id) ?? findTranscript(CLAUDE_PROJECTS_DIR, id);
  if (transcript) transcripts.set(id, transcript);
  return transcript && readSessionTitle(transcript);
}

// The name a process runs under, which VS Code names a terminal after until a program in it gives it a title.
function processName(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return undefined; // the process ended
  }
}

// The folder the windows share: in Windows' local app data, which a window in WSL reaches through the drives WSL
// mounts, so windows on Windows and in WSL list each other. Elsewhere, or when WSL can't reach it, this extension's own
// storage, which the windows of one machine share.
async function sharedFolder(context: vscode.ExtensionContext): Promise<string> {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, SHARED_FOLDER);
  if (process.env.WSL_DISTRO_NAME) {
    // What a program prints, or nothing when it fails or takes over 5 seconds: Windows' programs run through WSL's
    // interop, which can hang, as after the machine sleeps.
    const run = (file: string, args: string[], cwd?: string) =>
      promisify(execFile)(file, args, { cwd, timeout: 5_000 }).then(
        ({ stdout }) => stdout.trim(),
        () => "",
      );
    // WSL mounts Windows' drives at /mnt unless its settings put them elsewhere; wslpath knows where. From a WSL folder,
    // cmd.exe warns that it can't start in it, so it starts on C:.
    const drive = await run("wslpath", ["-u", "C:\\"]);
    const localAppData = drive && (await run("cmd.exe", ["/c", "echo %LOCALAPPDATA%"], drive));
    const inWsl = /^[A-Za-z]:\\/.test(localAppData) && (await run("wslpath", ["-u", localAppData]));
    if (inWsl) return join(inWsl, SHARED_FOLDER);
  }
  return context.globalStorageUri.fsPath;
}

type Sample = { cpu?: number; memory?: number; codexShells?: Set<number> };

// The window's CPU and memory and the shells running Codex, from the same /proc reading. Only CPU and memory
// wait for the second sample.
function usageSampler() {
  let last: { ticks: number; processes: Map<number, ProcessUse> } | undefined;
  return async (shells: number[]): Promise<Sample> => {
    if (process.platform !== "linux") return {};
    const [stat, processes] = await Promise.all([readFile("/proc/stat", "utf8"), readProcesses()]);
    const [before, now] = [last, { ticks: allTicks(stat), processes }];
    last = now;
    const codexShells = new Set<number>();
    for (const { codexShell } of processes.values()) if (codexShell !== undefined) codexShells.add(codexShell);
    const use = before ? treeUse([process.pid, ...shells], processes, before.processes, now.ticks - before.ticks) : {};
    return { ...use, codexShells };
  };
}

// What the tree's drags carry: the item dragged, which VS Code keeps as it is for a drop in the same tree.
const DRAGGED = "application/vnd.code.tree.terminalsdeck.windows";

// The list as a tree, in the side bar or wherever the user moved the view.
function windowTree(list: ReturnType<typeof windowList>) {
  const changed = new vscode.EventEmitter<void>();

  // VS Code remembers by a tree item's id whether it's collapsed, and doesn't take a new state for the same id. A
  // window collapsed or expanded in another window gets a new id, so VS Code takes its state from the list; one
  // collapsed or expanded here keeps its id. The ids are new each time the extension starts, so that VS Code's memory
  // of the tree from before doesn't override the list either.
  const start = Date.now().toString(36);
  const shown = new Map<string, { collapsed: boolean; generation: number }>();
  const idOf = (key: string) => `${start}:${shown.get(key)?.generation ?? 0}:${key}`;
  function show(key: string, collapsed: boolean) {
    const seen = shown.get(key);
    shown.set(key, { collapsed, generation: !seen ? 0 : seen.collapsed === collapsed ? seen.generation : seen.generation + 1 });
  }
  function toggled(item: Item, collapsed: boolean) {
    if (item.kind !== "window") return;
    shown.set(item.window.key, { collapsed, generation: shown.get(item.window.key)?.generation ?? 0 });
    list.setCollapsed(item.window.key, collapsed);
  }

  const dragAndDrop: vscode.TreeDragAndDropController<Item> = {
    dragMimeTypes: [DRAGGED],
    dropMimeTypes: [DRAGGED],
    handleDrag([item], data) {
      if (item?.kind === "window" || item?.kind === "terminal") data.set(DRAGGED, new vscode.DataTransferItem(item));
    },
    async handleDrop(target, data) {
      const item: Item | undefined = data.get(DRAGGED)?.value;
      if (item && item.kind !== "newWindow") await list.drop(item, target);
    },
  };

  const provider: vscode.TreeDataProvider<Item> = {
    onDidChangeTreeData: changed.event,
    getParent: (item) => (item.kind === "terminal" ? { kind: "window", window: item.window } : undefined),
    getChildren(item): Item[] {
      if (!item) return [...list.windows().map((window) => ({ kind: "window" as const, window })), { kind: "newWindow" }];
      if (item.kind !== "window") return [];
      const { window } = item;
      return window.terminals.map((terminal) => ({ kind: "terminal" as const, window, terminal }));
    },
    getTreeItem(item) {
      const { label, description, tooltip, icon } = display(item);
      const tree = new vscode.TreeItem(label);
      tree.description = description;
      tree.tooltip = tooltip;
      tree.iconPath = new vscode.ThemeIcon(icon);
      switch (item.kind) {
        case "window": {
          const { window } = item;
          const isCollapsed = list.collapsed(window.key);
          show(window.key, isCollapsed);
          tree.collapsibleState = isCollapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
          tree.id = idOf(window.key);
          tree.contextValue = "window"; // for the + that opens a terminal in it: package.json's view/item/context menu
          tree.command = { command: "terminalsDeck.act", title: "Bring the window forward", arguments: [item, "focus"] };
          return tree;
        }
        case "terminal": {
          tree.id = `${idOf(item.window.key)}/${item.terminal.pid}`;
          tree.contextValue = "terminal"; // for its rename and kill: package.json's view/item/context menu
          tree.command = { command: "terminalsDeck.act", title: "Show the terminal", arguments: [item, "terminal"] };
          return tree;
        }
        case "newWindow": {
          tree.id = "new-window";
          tree.command = { command: "terminalsDeck.newWindow", title: "New Window" };
          return tree;
        }
      }
    },
  };

  return { provider, dragAndDrop, toggled, subscription: list.onDidChange(() => changed.fire()) };
}

// A panel's row, or a row under one, with its id when it has rows under it.
type PanelNode = { row: PanelRow; id?: string; panel?: { index: number; refreshable: boolean } };

// The nodes of the rows under a row. A row that holds rows, a group, gets an id from its label, so that VS Code keeps it
// open or collapsed as rows come and go; a label that a row above it has too gets a number, since ids are unique.
function panelNodes(rows: PanelRow[], parent: string): PanelNode[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    if (!row.children) return { row };
    const times = seen.get(row.label) ?? 0;
    seen.set(row.label, times + 1);
    return { row, id: `${parent}/${row.label}${times > 0 ? `#${times}` : ""}` };
  });
}

// The panels as a tree, under the list in the side bar.
function panelTree(panels: ReturnType<typeof panelRunner>) {
  const changed = new vscode.EventEmitter<void>();
  const provider: vscode.TreeDataProvider<PanelNode> = {
    onDidChangeTreeData: changed.event,
    getChildren(node) {
      if (node) return panelNodes(node.row.children ?? [], node.id!);
      return panels.panels().map((panel, index) => {
        const row = panelRows(panel);
        // An id that stays as the rows under it change, so that VS Code keeps the panel open or collapsed. VS Code
        // shows a panel that had no rows collapsed once it has some, so a panel that has rows gets an id of its own,
        // and opens.
        const open = (row.children ?? []).length > 0;
        return { row, id: `${index}:${panel.setting.title}:${open}`, panel: { index, refreshable: panel.setting.command !== undefined } };
      });
    },
    getTreeItem({ row, id, panel }) {
      const tree = new vscode.TreeItem(row.label);
      tree.description = row.description;
      tree.tooltip = row.tooltip;
      if (row.icon) tree.iconPath = new vscode.ThemeIcon(row.icon);
      if (row.link) tree.command = { command: "terminalsDeck.openPanelLink", title: "Open", arguments: [row.link] };
      if (id === undefined) return tree;
      tree.id = id;
      const open = (row.children ?? []).length > 0;
      tree.collapsibleState = open ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None;
      if (panel?.refreshable) tree.contextValue = "panel"; // for its refresh: package.json's view/item/context menu
      return tree;
    },
  };
  return { provider, subscription: panels.onDidChange(() => changed.fire()) };
}

let shared: ReturnType<typeof sharedWindows> | undefined;
// Set as the window closes, so that no report brings back its file once it's removed.
let closing = false;
// The window's reports, one after another, so that a slower, older one can't save its list over a newer one.
let reports: Promise<unknown> = Promise.resolve();

export async function activate(context: vscode.ExtensionContext) {
  // Any web page or program can open a link to this extension, so a link acts only with the key this window puts in
  // its own link, which only the shared folder and the report URL get.
  const key = randomBytes(16).toString("hex");
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: (uri) => {
        const [action, query] = [uri.path.slice(1), new URLSearchParams(uri.query)];
        if (query.get("key") === key && Object.hasOwn(actions, action)) return actions[action]!(query);
      },
    }),
  );

  // Opens only this extension's links: any program of the user's can write a window's link in the shared folder.
  const open = (link: string) => {
    const uri = vscode.Uri.parse(link);
    if (uri.scheme === vscode.env.uriScheme && uri.authority === context.extension.id) vscode.env.openExternal(uri);
  };
  const id = vscode.env.sessionId.replace(/[^\w-]/g, "");
  const [folder, link] = await Promise.all([
    sharedFolder(context),
    vscode.env.asExternalUri(vscode.Uri.parse(`${vscode.env.uriScheme}://${context.extension.id}/`)).then((uri) => {
      const link = uri.toString(true);
      return `${link}${link.includes("?") ? "&" : "?"}key=${key}`;
    }),
  ]);
  const windows = sharedWindows(folder, id);
  shared = windows;
  // A row's action: this window's runs here; another's, in that window, by its link. A terminal's carries its shell.
  // Bringing this window forward takes its link too: from the list's own window, nothing run here would.
  const act = (item: Item, action: string, extra: Record<string, string> = {}) => {
    if (item.kind === "newWindow") return;
    const params = item.kind === "terminal" ? { pid: String(item.terminal.pid), ...extra } : extra;
    const here = item.window.id === id && action !== "focus";
    return here ? actions[action]?.(new URLSearchParams(params)) : open(actionLink(item.window.link, action, params));
  };

  const list = windowList(windows);
  const windowsTree = windowTree(list);
  const tree = vscode.window.createTreeView("terminalsDeck.windows", { treeDataProvider: windowsTree.provider, dragAndDropController: windowsTree.dragAndDrop });
  const panels = panelRunner();
  const panelsView = panelTree(panels);
  const panelsTree = vscode.window.createTreeView("terminalsDeck.panels", { treeDataProvider: panelsView.provider });
  const editor = listEditor(context, list, panels);
  // Whether a view shows the list, which is read again only then.
  const listShown = () => tree.visible || editor.visible();
  // Whether a view shows the panels, whose programs run only then: the side bar's, or the editor tab, under the list.
  const panelsShown = () => panelsTree.visible || editor.visible();
  // The setting's panels. The side bar shows its Panels view only when there are some.
  const configure = () => {
    const settings = panelSettings(vscode.workspace.getConfiguration("terminalsDeck").get("panels"));
    panels.configure(settings);
    vscode.commands.executeCommand("setContext", "terminalsDeck.hasPanels", settings.length > 0);
  };
  configure();
  // The panels' total on the side bar icon: this window's counts, or while its panels don't run, another window's.
  const badge = () => {
    panelsTree.badge = panelBadge(panels.counts() ?? list.windows().find((window) => window.id !== id && window.panels)?.panels);
  };
  // The tree's menus give a command the row's item; the editor tab's, the row's data-vscode-context (src/webview.ts).
  const itemOf = (row: Item | RowRef) => ("kind" in row ? row : list.row(row.windowId, row.pid));
  context.subscriptions.push(
    tree,
    windowsTree.subscription,
    panelsTree,
    panelsView.subscription,
    panels,
    panels.onDidChange(badge),
    list.onDidChange(badge),
    panelsTree.onDidChangeVisibility(() => panels.setShown(panelsShown())),
    vscode.workspace.onDidChangeConfiguration((event) => event.affectsConfiguration("terminalsDeck.panels") && configure()),
    vscode.commands.registerCommand("terminalsDeck.openPanelLink", (link: string) => panels.opens(link) && vscode.env.openExternal(vscode.Uri.parse(link))),
    // The tree's menu gives the panel's node; the editor tab's page, the panel's place in the list.
    vscode.commands.registerCommand("terminalsDeck.refreshPanel", (target: PanelNode | number) =>
      panels.refresh(typeof target === "number" ? target : (target.panel?.index ?? -1)),
    ),
    tree.onDidCollapseElement(({ element }) => windowsTree.toggled(element, true)),
    tree.onDidExpandElement(({ element }) => windowsTree.toggled(element, false)),
    vscode.commands.registerCommand("terminalsDeck.act", act),
    vscode.commands.registerCommand("terminalsDeck.newWindow", newWindow),
    vscode.commands.registerCommand("terminalsDeck.newTerminal", (row: Item | RowRef) => {
      const item = itemOf(row);
      if (item) return act(item, "newTerminal");
    }),
    vscode.commands.registerCommand("terminalsDeck.killTerminal", (row: Item | RowRef) => {
      const item = itemOf(row);
      if (item) return act(item, "killTerminal");
    }),
    vscode.commands.registerCommand("terminalsDeck.renameTerminal", async (row: Item | RowRef) => {
      const item = itemOf(row);
      if (item?.kind !== "terminal") return;
      const name = await vscode.window.showInputBox({ prompt: "The terminal's new name", value: item.terminal.name });
      if (name) await act(item, "renameTerminal", { name });
    }),
  );

  // The list highlights this window's active terminal when it becomes active, and when the window comes forward, as a
  // link to one of its terminals brings it. A new terminal's row comes with the window's next report, so the highlight
  // waits for it, as it waits for the list to be shown, since revealing a row shows a hidden list. A collapsed window's
  // terminal isn't highlighted: revealing it would expand the window, in every window's list.
  let highlighting = false;
  const highlight = async () => {
    highlighting = true;
    const pid = await vscode.window.activeTerminal?.processId;
    const row = pid === undefined ? undefined : list.row(id, pid);
    if ((pid !== undefined && !row) || !tree.visible) return;
    highlighting = false;
    if (!row || list.collapsed(row.window.key)) return;
    await tree.reveal(row, { focus: false }).then(undefined, () => undefined); // the terminal closed meanwhile
  };
  let focused = vscode.window.state.focused;
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTerminal(highlight),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused && !focused) highlight();
      focused = state.focused;
    }),
    list.onDidChange(() => highlighting && highlight()),
    tree.onDidChangeVisibility(({ visible }) => {
      if (!visible) return;
      list.refresh();
      if (highlighting) highlight();
    }),
  );
  highlight();

  const sample = usageSampler();
  let latest: Sample = {};
  // Writes this window's part of the list, and posts the window's report to the URL the setting holds. Every 5 seconds,
  // it samples the window's CPU and memory too; on a change in between, it gives the last sample.
  const reportNow = async (sampling: boolean) => {
    const terminals = await shellTerminals();
    const shells = terminals.map(({ pid }) => pid);
    if (sampling) latest = await sample(shells).catch(() => ({}));
    const { codexShells, ...use } = latest;
    // Claude's sessions, by the shell they run in.
    const sessions = new Map(process.platform === "linux" ? [...readAgentShells(CLAUDE_SESSIONS_DIR)].map(([id, shell]) => [shell, id] as const) : []);
    const folders = vscode.workspace.workspaceFolders ?? [];
    const counts = panels.counts();
    if (closing) return; // the window's file is being removed
    await windows
      .write({
        link,
        name: folders.map((folder) => folder.name).join(", ") || "Empty window",
        folders: folders.map((folder) => folder.uri.fsPath),
        terminals: terminals.map(({ terminal, pid }) => {
          const folder = terminal.shellIntegration?.cwd?.fsPath;
          const session = sessions.get(pid);
          // Claude doesn't always give its terminal a title, and VS Code then names it after its shell.
          const name = (session !== undefined && terminal.name === processName(pid) && sessionTitle(session)) || terminal.name;
          const agent = session !== undefined ? { claude: true } : codexShells?.has(pid) ? { codex: true } : {};
          return { pid, name, ...(folder !== undefined && { folder }), ...agent };
        }),
        ...use,
        ...(counts && { panels: counts }),
      })
      .catch(() => undefined); // the folder can't be written now: the next report tries again
    // The list is read again while a view shows it, and, for the total on the side bar icon, while this window's own
    // panels don't run. The total is updated in any case: this window's counts go 2 minutes after its panels stop.
    if (listShown() || (panels.panels().length > 0 && !counts)) list.refresh();
    badge();
    // Only the user's own settings can hold the URL, not a folder's: package.json gives the setting the application
    // scope, so a folder opened can't have the window's report sent elsewhere.
    const url = vscode.workspace.getConfiguration("terminalsDeck").get<string>("reportUrl");
    if (!url) return;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(4_000), // the app may take the post and never answer
      body: JSON.stringify({
        link,
        folders: folders.map((folder) => folder.uri.toString()),
        workspace: vscode.workspace.workspaceFile !== undefined,
        terminals: shells,
        // The process this runs in, whose CPU and memory the app can add to its terminals'. Only from Linux, the one
        // system this extension reads processes on too.
        ...(process.platform === "linux" && { extensionHost: process.pid }),
      }),
    }).catch(() => undefined); // the app isn't running: the next report tries again
  };
  const report = (sampling = false) => (reports = reports.then(() => reportNow(sampling)).catch(() => undefined));
  report(true);
  // Each second, whether a view shows the panels, as the editor tab's visibility comes with no event here, and the list,
  // while a view shows it.
  const timers = [
    setInterval(() => report(true), 5_000),
    setInterval(() => {
      panels.setShown(panelsShown());
      if (listShown()) list.refresh();
    }, 1_000),
  ];
  // Events come in bursts, as when a window restores its terminals, so a report waits a moment for the burst to end.
  let pending: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(pending);
    pending = setTimeout(report, 100);
  };
  context.subscriptions.push(
    { dispose: () => [...timers, pending].forEach(clearTimeout) },
    vscode.workspace.onDidChangeWorkspaceFolders(changed),
    vscode.window.onDidOpenTerminal(changed),
    vscode.window.onDidCloseTerminal(changed),
    vscode.window.onDidChangeTerminalShellIntegration(changed),
    renamed.event(changed),
    panels.onDidChange(changed), // for the counts in the window's report
  );
}

// This window leaves the list as it closes or reloads, once the report it may be writing is done.
export async function deactivate() {
  closing = true;
  await reports;
  await shared?.remove();
}
