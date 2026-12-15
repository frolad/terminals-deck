// The list both of the extension's views show, the tree in the side bar and the one in an editor tab: the windows
// sharing the folder, each with its terminals under it, read again while a view shows it. A window collapsed, or a row
// dropped on another, in either view, changes the folder, so every window's list shows it.
import { win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { sharedWindows, SharedWindow, Terminal } from "./windows.ts";

export type Item =
  | { kind: "window"; window: SharedWindow }
  | { kind: "terminal"; window: SharedWindow; terminal: Terminal }
  | { kind: "newWindow" };
// A window's row or a terminal's: the rows that move.
type Row = Exclude<Item, { kind: "newWindow" }>;

const GB = 2 ** 30;

export function windowList(shared: ReturnType<typeof sharedWindows>) {
  let current: Awaited<ReturnType<typeof shared.list>> = { windows: [], collapsed: [] };
  const listeners = new Set<() => void>();

  // One step on the folder at a time. A list read while this window changed the folder may predate the change, so it
  // is dropped for the one read after.
  let queue = Promise.resolve();
  let changes = 0;
  const enqueue = (step: () => Promise<unknown>) => (queue = queue.then(step).then(() => undefined, () => undefined));
  const refresh = () => {
    const at = changes;
    return enqueue(async () => {
      const next = await shared.list();
      if (at !== changes || isDeepStrictEqual(next, current)) return;
      current = next;
      listeners.forEach((listener) => listener());
    });
  };
  const change = (step: () => Promise<unknown>) => {
    changes++;
    enqueue(step);
    return refresh();
  };

  // A window's row, or its terminal's, once the list has it.
  function row(windowId: string, pid?: number): Row | undefined {
    const window = current.windows.find((window) => window.id === windowId);
    if (!window || pid === undefined) return window && { kind: "window", window };
    const terminal = window.terminals.find((terminal) => terminal.pid === pid);
    return terminal && { kind: "terminal", window, terminal };
  }

  // A window goes before the window it's dropped on, or the window of the terminal it's dropped on, or at the end when
  // dropped below the list. A terminal goes before a terminal of its window, or at the end when dropped on its window.
  function drop(item: Row, target: Item | undefined): Promise<void> {
    const onto = target?.kind === "newWindow" ? undefined : target; // the end of the list
    if (item.kind === "window") return change(() => shared.moveWindow(item.window.key, onto?.window.key));
    if (onto?.window.key !== item.window.key) return Promise.resolve();
    return change(() => shared.moveTerminal(item.window.key, item.terminal.pid, onto.kind === "terminal" ? onto.terminal.pid : undefined));
  }

  return {
    windows: () => current.windows,
    collapsed: (key: string) => current.collapsed.includes(key),
    setCollapsed: (key: string, collapsed: boolean) => change(() => shared.setCollapsed(key, collapsed)),
    refresh,
    row,
    drop,
    onDidChange(listener: () => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
}

// What a row shows, in either view: its label, the text after it, its tooltip, and its icon, by its name in VS Code's
// icon font.
export function display(item: Item): { label: string; description?: string; tooltip?: string; icon: string } {
  switch (item.kind) {
    case "window": {
      const { window } = item;
      const description =
        window.cpu !== undefined && window.memory !== undefined
          ? `${window.cpu < 10 ? window.cpu.toFixed(1) : Math.round(window.cpu)}% · ${(window.memory / GB).toFixed(1)} GB`
          : undefined;
      return { label: window.name, description, tooltip: window.folders.join("\n"), icon: "vscode" };
    }
    case "terminal": {
      const { terminal } = item;
      const description = terminal.folder && win32.basename(terminal.folder); // either separator
      const icon = terminal.claude ? "sparkle" : terminal.codex ? "robot" : "terminal";
      return { label: terminal.name, description, tooltip: terminal.folder, icon };
    }
    case "newWindow":
      return { label: "New Window", icon: "add" };
  }
}
