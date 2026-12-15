// The VS Code windows this extension runs in, shared through a folder every window reaches. Each window keeps its own
// file there, windows/<id>.json, rewritten every few seconds, and the list is every window that rewrote its file
// lately. state.json keeps how the list was arranged: the order of the windows and of each window's terminals, and
// the windows collapsed.
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PanelCount } from "./panels.ts";

// pid: the terminal's shell; claude and codex mark sessions running in it.
export type Terminal = { pid: number; name: string; folder?: string; claude?: boolean; codex?: boolean };
// link: reaches the window, as VS Code made it for this extension; cpu and memory: its use, which only a window in WSL
// knows; panels: the counts of the panels it runs (src/panels.ts), for every window's side bar icon.
export type WindowReport = { link: string; name: string; folders: string[]; terminals: Terminal[]; cpu?: number; memory?: number; panels?: PanelCount[] };
// key: what the window's place in the list is kept by: its folders, which stay the same after VS Code restarts, or for
// a window with none, its id.
export type SharedWindow = WindowReport & { id: string; key: string };
// Windows by their keys, each window's terminals by their shells, by the window's key.
type State = { windows: string[]; terminals: Record<string, number[]>; collapsed: string[] };

// A window rewrites its file every 5 seconds; one that hasn't for 20 closed without removing it, or hangs.
const STALE_MS = 20_000;

export function sharedWindows(dir: string, id: string) {
  const windowsDir = join(dir, "windows");
  const file = join(windowsDir, `${id}.json`);
  const stateFile = join(dir, "state.json");

  async function write(report: WindowReport): Promise<void> {
    await mkdir(windowsDir, { recursive: true });
    await replace(file, report);
  }

  async function remove(): Promise<void> {
    await rm(file, { force: true });
  }

  // Any program of the user's can write in the folder.
  async function readState(): Promise<State> {
    const saved = await readFile(stateFile, "utf8").then(JSON.parse, () => undefined);
    const terminals = Object.entries(saved?.terminals instanceof Object ? saved.terminals : {}).filter(
      (entry): entry is [string, number[]] => Array.isArray(entry[1]) && entry[1].every(Number.isInteger),
    );
    return { windows: isStrings(saved?.windows) ? saved.windows : [], terminals: Object.fromEntries(terminals), collapsed: isStrings(saved?.collapsed) ? saved.collapsed : [] };
  }

  // The windows open, in the list's order, and how the list is arranged.
  async function current(): Promise<{ windows: SharedWindow[]; state: State }> {
    const [files, state] = await Promise.all([readdir(windowsDir).catch(() => []), readState()]);
    const windows = (await openWindows(files.filter((name) => name.endsWith(".json"))))
      .sort((a, b) => a.name.localeCompare(b.name))
      .sort(byOrder(state.windows, ({ key }) => key));
    for (const window of windows) window.terminals.sort(byOrder(state.terminals[window.key] ?? [], ({ pid }) => pid));
    return { windows, state };
  }

  async function openWindows(files: string[]): Promise<SharedWindow[]> {
    // A file can go between the folder's list and its read, when its window closes.
    const read = (
      await Promise.all(
        files.map(async (name) => {
          const path = join(windowsDir, name);
          const read = await Promise.all([readFile(path, "utf8").then(JSON.parse), stat(path)]).catch(() => undefined);
          if (!read || !isReport(read[0])) return [];
          const [report, { mtimeMs }] = read;
          const id = basename(name, ".json");
          return [{ window: { ...report, id, key: report.folders.join("\n") || id }, path, writtenAt: mtimeMs }];
        }),
      )
    ).flat();
    // The folder is on Windows, and WSL's clock can drift from Windows' after the machine sleeps, so the time this
    // window last wrote its own file, by the folder's clock, is now; before it has written one, the newest file's time.
    const now = read.find(({ window }) => window.id === id)?.writtenAt ?? Math.max(...read.map(({ writtenAt }) => writtenAt));
    const stale = ({ writtenAt }: { writtenAt: number }) => now - writtenAt > STALE_MS;
    await Promise.all(read.filter(stale).map(({ path }) => rm(path, { force: true })));
    return read.filter((each) => !stale(each)).map(({ window }) => window);
  }

  async function list(): Promise<{ windows: SharedWindow[]; collapsed: string[] }> {
    const { windows, state } = await current();
    return { windows, collapsed: state.collapsed };
  }

  // Moves a window before another, or to the end. A window closed now keeps its place for when it opens again.
  async function moveWindow(key: string, before?: string): Promise<void> {
    const { windows, state } = await current();
    const keys = windows.map((window) => window.key);
    if (!keys.includes(key) || (before !== undefined && !keys.includes(before))) return;
    await replace(stateFile, { ...state, windows: moved([...state.windows, ...keys.filter((each) => !state.windows.includes(each))], key, before) });
  }

  // Moves a terminal before another of its window, or to the end. A shell's id is a new one after VS Code restarts.
  async function moveTerminal(key: string, pid: number, before?: number): Promise<void> {
    const { windows, state } = await current();
    const pids = windows.find((window) => window.key === key)?.terminals.map((terminal) => terminal.pid) ?? [];
    if (!pids.includes(pid) || (before !== undefined && !pids.includes(before))) return;
    await replace(stateFile, { ...state, terminals: { ...state.terminals, [key]: moved(pids, pid, before) } });
  }

  async function setCollapsed(key: string, collapsed: boolean): Promise<void> {
    const state = await readState();
    await replace(stateFile, { ...state, collapsed: [...state.collapsed.filter((each) => each !== key), ...(collapsed ? [key] : [])] });
  }

  return { write, remove, list, moveWindow, moveTerminal, setCollapsed };
}

// keys with key moved before another of them, or to the end. Before itself, it stays where it is.
function moved<T>(keys: T[], key: T, before: T | undefined): T[] {
  if (before === key) return keys;
  const rest = keys.filter((each) => each !== key);
  rest.splice(before === undefined ? rest.length : rest.indexOf(before), 0, key);
  return rest;
}

// Sorts what order names first, in its order, and the rest after, in the order they came.
function byOrder<T, K>(order: K[], keyOf: (item: T) => K): (a: T, b: T) => number {
  const place = (item: T) => {
    const index = order.indexOf(keyOf(item));
    return index === -1 ? order.length : index;
  };
  return (a, b) => place(a) - place(b);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((each) => typeof each === "string");
}

// A window's file as this extension writes it. Any program of the user's can write in the folder.
function isReport(value: any): value is WindowReport {
  return (
    typeof value?.link === "string" &&
    typeof value.name === "string" &&
    isStrings(value.folders) &&
    Array.isArray(value.terminals) &&
    value.terminals.every((terminal: any) => Number.isInteger(terminal?.pid) && typeof terminal.name === "string") &&
    (value.panels === undefined || (Array.isArray(value.panels) && value.panels.every((panel: any) => typeof panel?.title === "string" && Number.isInteger(panel.count))))
  );
}

// Writes the file whole or not at all, as another window may read it at any moment: a file renamed over another
// replaces it in one step.
async function replace(file: string, value: unknown): Promise<void> {
  const next = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(next, JSON.stringify(value));
    await rename(next, file);
  } catch (error) {
    await rm(next, { force: true });
    throw error;
  }
}

// The link that asks a window for an action: the window's link, which VS Code made for it, with the action as its path
// and its parameters added to the window's own. VS Code decodes a link's query once before the window reads it, which
// would leave a "&", "+" or "%" in a value to break the query, so each value is encoded once more.
export function actionLink(link: string, action: string, params: Record<string, string>): string {
  const url = new URL(link);
  url.pathname = `/${action}`;
  const encoded = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, encodeURIComponent(value)]));
  url.search = [url.search.slice(1), new URLSearchParams(encoded).toString()].filter(Boolean).join("&");
  return url.href;
}
