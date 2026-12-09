// Terminals Deck. Its view, in VS Code's secondary sidebar, lists every VS Code window with its terminals. VS Code
// shows an extension only its own window's terminals, so each window keeps its part of the list in a folder every
// window reaches (src/windows.ts), and acts in another window by opening a link to it,
// vscode://<this extension's id>/<action>?windowId=<id>: VS Code put the window's id in the link it gave that window,
// routes the link to the window by it, and brings the window forward once the link is handled. When the
// terminalsDeck.reportUrl setting holds a URL, each window also posts there, every 5 seconds, its link, its folders,
// whether it is a workspace, and its terminals' shells, for another app to list and reach the windows.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { readAgentShells, readSessionTitle } from "./claude.ts";
import { parseCpuTimes, readProcesses, treeUse, type CpuTimes, type ProcessUse } from "./processes.ts";
import { actionLink, inWsl, sharedWindows, type SharedWindow, type Terminal } from "./windows.ts";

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
  // A terminal as VS Code's + button opens one.
  newTerminal: async () => {
    await vscode.commands.executeCommand("workbench.action.terminal.new");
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
// closed first.
function activated(terminal: vscode.Terminal): Promise<boolean> {
  if (vscode.window.activeTerminal === terminal) return Promise.resolve(true);
  return new Promise((resolve) => {
    const listeners = [
      vscode.window.onDidChangeActiveTerminal((active) => active === terminal && done(true)),
      vscode.window.onDidCloseTerminal((closed) => closed === terminal && done(false)),
    ];
    const done = (shown: boolean) => {
      listeners.forEach((listener) => listener.dispose());
      resolve(shown);
    };
    terminal.show(true);
  });
}

// The terminal whose shell is the link's pid.
async function terminalOf(query: URLSearchParams): Promise<vscode.Terminal | undefined> {
  const pid = Number(query.get("pid"));
  for (const terminal of vscode.window.terminals) if ((await terminal.processId) === pid) return terminal;
}

// A Claude session's name, as Claude Code shows it: the one the user gave it, else the one Claude made up, from its
// transcript. A transcript, once found, stays where it is.
const transcripts = new Map<string, string>();
function sessionTitle(id: string): string | undefined {
  let transcript = transcripts.get(id);
  if (!transcript) {
    let projects: string[] = [];
    try {
      projects = readdirSync(CLAUDE_PROJECTS_DIR);
    } catch {} // no session has saved a transcript yet
    transcript = projects.map((project) => join(CLAUDE_PROJECTS_DIR, project, `${id}.jsonl`)).find((file) => existsSync(file));
    if (transcript) transcripts.set(id, transcript);
  }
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

// The folder the windows share: in Windows' local app data, which a window in WSL reaches through /mnt/c, so windows on
// Windows and in WSL list each other. Elsewhere, this extension's own storage, which the windows of one machine share.
async function sharedFolder(context: vscode.ExtensionContext): Promise<string> {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, SHARED_FOLDER);
  if (process.env.WSL_DISTRO_NAME) {
    // From a WSL folder, cmd.exe warns that it can't start in it.
    const localAppData = await promisify(execFile)("cmd.exe", ["/c", "echo %LOCALAPPDATA%"], { cwd: "/mnt/c" }).then(
      ({ stdout }) => stdout.trim(),
      () => "", // this WSL can't run Windows' programs
    );
    if (/^[A-Za-z]:\\/.test(localAppData)) return join(inWsl(localAppData), SHARED_FOLDER);
  }
  return context.globalStorageUri.fsPath;
}

// The CPU, as a share of all cores, and the memory of this window's processes since the last sample: the extension
// host's process tree and its terminals'. Only WSL has /proc to read them from; the first sample has nothing to
// compare with.
function usageSampler() {
  let last: { cpu: CpuTimes; processes: Map<number, ProcessUse> } | undefined;
  return async (shells: number[]): Promise<{ cpu?: number; memory?: number }> => {
    if (process.platform !== "linux") return {};
    const [stat, processes] = await Promise.all([readFile("/proc/stat", "utf8"), readProcesses()]);
    const [before, now] = [last, { cpu: parseCpuTimes(stat), processes }];
    last = now;
    return before ? treeUse([process.pid, ...shells], processes, before.processes, now.cpu.total - before.cpu.total) : {};
  };
}

type Item =
  | { kind: "window"; window: SharedWindow }
  | { kind: "terminal"; window: SharedWindow; terminal: Terminal }
  | { kind: "newWindow" };

// What the tree's drags carry: the item dragged, which VS Code keeps as it is for a drop in the same tree.
const DRAGGED = "application/vnd.code.tree.terminalsdeck.windows";

const GB = 2 ** 30;

// The windows sharing the folder, each with its terminals under it, read again every second. A window or terminal
// dropped on another moves before it, in every window's list.
function windowTree(shared: ReturnType<typeof sharedWindows>) {
  let current: Awaited<ReturnType<typeof shared.list>> = { windows: [], collapsed: [] };
  let listed = "";
  const changed = new vscode.EventEmitter<void>();

  // One step on the folder at a time. A list read while this window changed the folder may predate the change, so it
  // is dropped for the one read after.
  let queue = Promise.resolve();
  let changes = 0;
  const enqueue = (step: () => Promise<unknown>) => (queue = queue.then(step).then(() => undefined, () => undefined));
  const refresh = () => {
    const at = changes;
    return enqueue(async () => {
      const next = await shared.list();
      if (at !== changes || JSON.stringify(next) === listed) return;
      [current, listed] = [next, JSON.stringify(next)];
      changed.fire();
    });
  };
  const change = (step: () => Promise<unknown>) => {
    changes++;
    enqueue(step);
    return refresh();
  };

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
    change(() => shared.setCollapsed(item.window.key, collapsed));
  }

  // A window goes before the window it's dropped on, or the window of the terminal it's dropped on, or at the end when
  // dropped below the list. A terminal goes before a terminal of its window, or at the end when dropped on its window.
  const dragAndDrop: vscode.TreeDragAndDropController<Item> = {
    dragMimeTypes: [DRAGGED],
    dropMimeTypes: [DRAGGED],
    handleDrag([item], data) {
      if (item?.kind === "window" || item?.kind === "terminal") data.set(DRAGGED, new vscode.DataTransferItem(item));
    },
    async handleDrop(target, data) {
      const item: Item | undefined = data.get(DRAGGED)?.value;
      if (item?.kind === "window") {
        await change(() => shared.moveWindow(item.window.key, target && target.kind !== "newWindow" ? target.window.key : undefined));
      } else if (item?.kind === "terminal" && target && target.kind !== "newWindow" && target.window.key === item.window.key) {
        await change(() => shared.moveTerminal(item.window.key, item.terminal.pid, target.kind === "terminal" ? target.terminal.pid : undefined));
      }
    },
  };

  // A window's terminal's row, once the list has it.
  function terminalRow(windowId: string, pid: number): Extract<Item, { kind: "terminal" }> | undefined {
    const window = current.windows.find((window) => window.id === windowId);
    const terminal = window?.terminals.find((terminal) => terminal.pid === pid);
    return window && terminal && { kind: "terminal", window, terminal };
  }
  const collapsed = (key: string) => current.collapsed.includes(key);

  const provider: vscode.TreeDataProvider<Item> = {
    onDidChangeTreeData: changed.event,
    getParent: (item) => (item.kind === "terminal" ? { kind: "window", window: item.window } : undefined),
    getChildren(item): Item[] {
      if (!item) return [...current.windows.map((window) => ({ kind: "window" as const, window })), { kind: "newWindow" }];
      if (item.kind !== "window") return [];
      const { window } = item;
      return window.terminals.map((terminal) => ({ kind: "terminal" as const, window, terminal }));
    },
    getTreeItem(item) {
      switch (item.kind) {
        case "window": {
          const { window } = item;
          const collapsed = current.collapsed.includes(window.key);
          show(window.key, collapsed);
          const tree = new vscode.TreeItem(window.name, collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
          tree.id = idOf(window.key);
          tree.iconPath = new vscode.ThemeIcon("vscode");
          tree.contextValue = "window"; // for the + that opens a terminal in it: package.json's view/item/context menu
          if (window.cpu !== undefined && window.memory !== undefined) {
            tree.description = `${window.cpu < 10 ? window.cpu.toFixed(1) : Math.round(window.cpu)}% · ${(window.memory / GB).toFixed(1)} GB`;
          }
          tree.tooltip = window.folders.join("\n");
          tree.command = { command: "terminalsDeck.act", title: "Bring the window forward", arguments: [window, "focus"] };
          return tree;
        }
        case "terminal": {
          const { window, terminal } = item;
          const tree = new vscode.TreeItem(terminal.name);
          tree.id = `${idOf(window.key)}/${terminal.pid}`;
          tree.iconPath = new vscode.ThemeIcon(terminal.claude ? "sparkle" : "terminal");
          tree.contextValue = "terminal"; // for its rename and kill: package.json's view/item/context menu
          tree.description = terminal.folder?.split(/[\\/]/).pop();
          tree.tooltip = terminal.folder;
          tree.command = { command: "terminalsDeck.act", title: "Show the terminal", arguments: [window, "terminal", { pid: String(terminal.pid) }] };
          return tree;
        }
        case "newWindow": {
          const tree = new vscode.TreeItem("New Window");
          tree.id = "new-window";
          tree.iconPath = new vscode.ThemeIcon("add");
          tree.command = { command: "terminalsDeck.newWindow", title: "New Window" };
          return tree;
        }
      }
    },
  };

  return { provider, dragAndDrop, refresh, toggled, terminalRow, collapsed, onDidChange: changed.event };
}

let shared: ReturnType<typeof sharedWindows> | undefined;

export async function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(vscode.window.registerUriHandler({ handleUri: (uri) => actions[uri.path.slice(1)]?.(new URLSearchParams(uri.query)) }));

  // Opens only this extension's links: any program of the user's can write a window's link in the shared folder.
  const open = (link: string) => {
    const uri = vscode.Uri.parse(link);
    if (uri.scheme === vscode.env.uriScheme && uri.authority === context.extension.id) vscode.env.openExternal(uri);
  };
  const id = vscode.env.sessionId.replace(/[^\w-]/g, "");
  const windows = sharedWindows(await sharedFolder(context), id);
  shared = windows;
  // This window's actions run here; another's, in that window, by its link. vscode.Uri.parse decodes the link's query
  // once before the window reads it, which would leave a "&", "+" or "%" in a value to break the query, so each value is
  // encoded once more.
  const act = (window: SharedWindow, action: string, params: Record<string, string> = {}) =>
    window.id === id
      ? actions[action]?.(new URLSearchParams(params))
      : open(actionLink(window.link, action, Object.fromEntries(Object.entries(params).map(([key, value]) => [key, encodeURIComponent(value)]))));

  const list = windowTree(windows);
  const tree = vscode.window.createTreeView("terminalsDeck.windows", { treeDataProvider: list.provider, dragAndDropController: list.dragAndDrop });
  context.subscriptions.push(
    tree,
    tree.onDidCollapseElement(({ element }) => list.toggled(element, true)),
    tree.onDidExpandElement(({ element }) => list.toggled(element, false)),
    vscode.commands.registerCommand("terminalsDeck.act", act),
    vscode.commands.registerCommand("terminalsDeck.newWindow", newWindow),
    vscode.commands.registerCommand("terminalsDeck.newTerminal", ({ window }: { window: SharedWindow }) => act(window, "newTerminal")),
    vscode.commands.registerCommand("terminalsDeck.killTerminal", ({ window, terminal }: { window: SharedWindow; terminal: Terminal }) =>
      act(window, "killTerminal", { pid: String(terminal.pid) }),
    ),
    vscode.commands.registerCommand("terminalsDeck.renameTerminal", async ({ window, terminal }: { window: SharedWindow; terminal: Terminal }) => {
      const name = await vscode.window.showInputBox({ prompt: "The terminal's new name", value: terminal.name });
      if (name) await act(window, "renameTerminal", { pid: String(terminal.pid), name });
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
    const row = pid === undefined ? undefined : list.terminalRow(id, pid);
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
  );
  highlight();

  const link = (await vscode.env.asExternalUri(vscode.Uri.parse(`${vscode.env.uriScheme}://${context.extension.id}/`))).toString(true);
  const sample = usageSampler();
  let use: { cpu?: number; memory?: number } = {};
  // Writes this window's part of the list, and posts the window's report to the URL the setting holds. Every 5 seconds,
  // it samples the window's CPU and memory too; on a change in between, it gives the last sample.
  const report = async (sampling = false) => {
    const terminals = (await Promise.all(vscode.window.terminals.map(async (terminal) => ({ terminal, pid: await terminal.processId })))).flatMap(
      ({ terminal, pid }) => (pid === undefined ? [] : [{ terminal, pid }]),
    );
    const shells = terminals.map(({ pid }) => pid);
    if (sampling) use = await sample(shells).catch(() => ({}));
    // Claude's sessions, by the shell they run in.
    const sessions = new Map(process.platform === "linux" ? [...readAgentShells(CLAUDE_SESSIONS_DIR)].map(([id, shell]) => [shell, id] as const) : []);
    const folders = vscode.workspace.workspaceFolders ?? [];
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
          return { pid, name, ...(folder !== undefined && { folder }), ...(session !== undefined && { claude: true }) };
        }),
        ...use,
      })
      .catch(() => undefined); // the folder can't be written now: the next report tries again
    list.refresh();
    // Only the user's own settings can hold the URL, not a folder's: package.json gives the setting the application
    // scope, so a folder opened can't have the window's report sent elsewhere.
    const url = vscode.workspace.getConfiguration("terminalsDeck").get<string>("reportUrl");
    if (!url) return;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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
  report(true);
  const timers = [setInterval(() => report(true), 5_000), setInterval(list.refresh, 1_000)];
  const changed = () => report();
  context.subscriptions.push(
    { dispose: () => timers.forEach(clearInterval) },
    vscode.workspace.onDidChangeWorkspaceFolders(changed),
    vscode.window.onDidOpenTerminal(changed),
    vscode.window.onDidCloseTerminal(changed),
    vscode.window.onDidChangeTerminalShellIntegration(changed),
    renamed.event(changed),
  );
}

// This window leaves the list as it closes or reloads.
export function deactivate() {
  return shared?.remove();
}
