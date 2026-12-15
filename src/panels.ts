// Panels under the list, each showing what a program of the user's prints, such as unread messages, and opening a link
// on a click. The terminalsDeck.panels setting lists them: a title, and optionally an icon, a link, the program with
// its arguments, and every how many seconds it runs. The program prints a line of JSON for each change,
// {"count": 3, "items": [{"label": "…", "description": "…", "link": "…"}], "error": "…"}, where an item may hold items
// of its own, as a group: one that keeps running pushes each change as it comes, and one that exits runs again after
// `every` seconds.
// The programs run only while a view shows the panels. The window reports the counts with its part of the list
// (src/windows.ts), so that another window shows their total on its side bar icon too, except a panel's whose badge
// setting is false.
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";

export type PanelSetting = { title: string; icon?: string; link?: string; command?: string[]; every: number; badge?: false };
export type PanelItem = { label: string; description?: string; link?: string; items?: PanelItem[] };
// error: what the program reports going wrong while it keeps running.
export type Content = { count?: number; items: PanelItem[]; error?: string };
// error: why the program's last run failed, or its last line isn't JSON.
export type Panel = { setting: PanelSetting; content?: Content; error?: string };
// A panel's count, as a window reports it.
export type PanelCount = { title: string; count: number };
// What a row shows, in either view: a panel's, or one under it, with the rows under it.
export type PanelRow = { label: string; description?: string; tooltip?: string; icon?: string; link?: string; children?: PanelRow[] };

const EVERY = 60;
const MIN_EVERY = 5;
// How long the counts stay in the window's report after the programs stop, for the other windows' icons.
const KEEP_MS = 2 * 60_000;

// The panels the setting lists. Settings files can hold anything, so an entry without a title is left out.
export function panelSettings(value: unknown): PanelSetting[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((each): PanelSetting[] => {
    if (typeof each?.title !== "string") return [];
    const command = isStrings(each.command) && each.command.length > 0 ? each.command : undefined;
    return [
      {
        title: each.title,
        every: typeof each.every === "number" ? Math.max(MIN_EVERY, each.every) : EVERY,
        ...(typeof each.icon === "string" && { icon: each.icon }),
        ...(typeof each.link === "string" && { link: each.link }),
        ...(command && { command }),
        ...(each.badge === false && { badge: false as const }),
      },
    ];
  });
}

// A line the program printed, or undefined when it isn't a JSON object. An item without a label is left out.
export function readContent(line: string): Content | undefined {
  let value: any;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return {
    ...(Number.isInteger(value.count) && value.count >= 0 && { count: value.count }),
    items: readItems(value.items),
    ...(typeof value.error === "string" && value.error && { error: value.error }),
  };
}

function readItems(value: unknown): PanelItem[] {
  return (Array.isArray(value) ? value : []).flatMap((item: any): PanelItem[] => {
    if (typeof item?.label !== "string") return [];
    const items = readItems(item.items);
    return [
      {
        label: item.label,
        ...(typeof item.description === "string" && { description: item.description }),
        ...(typeof item.link === "string" && { link: item.link }),
        ...(items.length > 0 && { items }),
      },
    ];
  });
}

// A panel's count when its program gives none: its items at the bottom, not the groups that hold them.
const counted = (items: PanelItem[]): number => items.reduce((total, item) => total + (item.items ? counted(item.items) : 1), 0);

// A panel's row, with the rows under it: its program's error, or the one its last line reports, then its items.
export function panelRows({ setting, content, error: failed }: Panel): PanelRow {
  const count = content && (content.count ?? counted(content.items));
  const error = failed ?? content?.error;
  const row = ({ label, description, link, items }: PanelItem): PanelRow => ({
    label,
    tooltip: label,
    ...(description && { description }),
    ...(link && { link }),
    ...(items && { children: items.map(row) }),
  });
  return {
    label: setting.title,
    icon: setting.icon ?? "bell",
    ...(count !== undefined && { description: String(count) }),
    ...(setting.link && { link: setting.link }),
    children: [...(error ? [{ label: error, tooltip: error, icon: "error" }] : []), ...(content?.items ?? []).map(row)],
  };
}

// The number on the side bar icon: the counts' total, with each panel's count in its tooltip. None for a total of 0.
export function panelBadge(counts: PanelCount[] | undefined): { value: number; tooltip: string } | undefined {
  const counted = (counts ?? []).filter(({ count }) => count > 0);
  const value = counted.reduce((total, { count }) => total + count, 0);
  return value > 0 ? { value, tooltip: counted.map(({ title, count }) => `${title}: ${count}`).join(", ") } : undefined;
}

// Each panel's program while it runs, or the timer that runs it again.
type Run = { child?: ChildProcess; timer?: ReturnType<typeof setTimeout> };

export function panelRunner(now = Date.now) {
  let panels: Panel[] = [];
  // By the panel's place in the list. What a run prints once another took its place, or after a stop, is dropped.
  let runs: (Run | undefined)[] = [];
  let shown = false;
  let stoppedAt: number | undefined;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  const update = (index: number, panel: Panel) => {
    panels[index] = panel;
    changed();
  };

  function run(index: number) {
    const { setting } = panels[index]!;
    const [program, ...args] = setting.command!;
    // Off Windows, the program leads a process group of its own, so that stopping it stops what it started too.
    const child = spawn(program!, args, { cwd: homedir(), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    const current: Run = { child };
    runs[index] = current;
    const live = () => runs[index] === current;

    let out = "";
    let err = "";
    const take = (line: string) => {
      if (!line.trim() || !live()) return;
      const content = readContent(line);
      update(index, content ? { setting, content } : { ...panels[index]!, error: `Not a line of JSON: ${line.trim().slice(0, 200)}` });
    };
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (out + chunk).split("\n");
      out = lines.pop()!;
      lines.forEach(take);
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (err = (err + chunk).slice(-2_000)));

    // A program that can't start reports an error, and may report its close too.
    let ended = false;
    const end = (error?: string) => {
      if (ended || !live()) return;
      ended = true;
      take(out);
      if (error) update(index, { ...panels[index]!, error });
      runs[index] = { timer: setTimeout(() => run(index), setting.every * 1_000) };
    };
    child.on("error", (error) => end(`Can't run ${program}: ${error.message}`));
    child.on("close", (code, signal) => {
      const said = err.trim().split("\n").at(-1)?.trim();
      end(code === 0 ? undefined : said || `${program} stopped: ${code === null ? signal : `exit code ${code}`}`);
    });
  }

  function stop(each: Run | undefined) {
    clearTimeout(each?.timer);
    const child = each?.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform === "win32") child.kill();
      else process.kill(-child.pid);
    } catch {
      // it ended meanwhile
    }
  }

  const start = () => panels.forEach((panel, index) => panel.setting.command && run(index));
  const stopAll = () => {
    runs.forEach(stop);
    runs = [];
  };

  return {
    panels: () => panels,
    // A new list of panels, which start with nothing to show.
    configure(settings: PanelSetting[]) {
      stopAll();
      panels = settings.map((setting) => ({ setting }));
      if (shown) start();
      changed();
    },
    // Whether a view shows the panels: their programs run only then.
    setShown(value: boolean) {
      if (value === shown) return;
      shown = value;
      if (shown) return start();
      stopAll();
      stoppedAt = now();
    },
    // Runs the panel's program again now, stopping the run that's on.
    refresh(index: number) {
      if (!shown || !panels[index]?.setting.command) return;
      stop(runs[index]);
      runs[index] = undefined;
      run(index);
    },
    // The panels' counts while their programs run, and for 2 minutes after they stop; none when there are no panels.
    // A panel whose badge is off has none.
    counts(): PanelCount[] | undefined {
      if (panels.length === 0 || (!shown && (stoppedAt === undefined || now() - stoppedAt > KEEP_MS))) return undefined;
      return panels.flatMap(({ setting, content }) =>
        content && setting.badge !== false ? [{ title: setting.title, count: content.count ?? counted(content.items) }] : [],
      );
    },
    // Whether a click may open the link: one of the panels' own, and not a file or a VS Code command, since a program
    // may build its links from what it reads, such as a message's text.
    opens(link: string): boolean {
      const scheme = /^([a-z][a-z\d+.-]+):/i.exec(link)?.[1]?.toLowerCase();
      if (!scheme || scheme === "file" || scheme === "command") return false;
      const holds = (items: PanelItem[]): boolean => items.some((item) => item.link === link || holds(item.items ?? []));
      return panels.some(({ setting, content }) => setting.link === link || holds(content?.items ?? []));
    },
    onDidChange(listener: () => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    dispose: stopAll,
  };
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((each) => typeof each === "string");
}
