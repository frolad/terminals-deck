import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { display, windowList } from "./list.ts";
import { sharedWindows, type WindowReport } from "./windows.ts";

const lab: WindowReport = {
  link: "vscode://frolad.terminals-deck/?windowId=2",
  name: "lab",
  folders: ["/home/me/code/lab"],
  terminals: [
    { pid: 356249, name: "✳ Fix the flaky test", folder: "/home/me/code/lab", claude: true },
    { pid: 334900, name: "bun", folder: "/home/me/code/lab/api" },
  ],
  cpu: 2.4,
  memory: 1_288_490_188,
};
const work: WindowReport = { link: "vscode://frolad.terminals-deck/?windowId=1", name: "work", folders: ["c:\\Users\\me\\work"], terminals: [] };
const notes: WindowReport = { link: "vscode://frolad.terminals-deck/?windowId=3", name: "notes", folders: ["/home/me/notes"], terminals: [] };

// Three windows open in one folder, and the list of the first, read once.
async function threeWindows() {
  const dir = await mkdtemp(join(tmpdir(), "terminals-deck-"));
  const windows = [sharedWindows(dir, "one"), sharedWindows(dir, "two"), sharedWindows(dir, "three")] as const;
  await Promise.all([windows[0].write(work), windows[1].write(lab), windows[2].write(notes)]);
  const list = windowList(windows[0]);
  await list.refresh();
  return { dir, windows, list, names: () => list.windows().map(({ name }) => name) };
}

test("a list read before a move is never shown: the views are told of the moved list only", async () => {
  const { list, windows } = await threeWindows();
  await windows[1].write({ ...lab, name: "lab, renamed" });
  const shown: string[][] = [];
  list.onDidChange(() => shown.push(list.windows().map(({ name }) => name)));
  void list.refresh();
  await list.drop(list.row("one")!, list.row("two"));
  assert.deepEqual(shown, [["work", "lab, renamed", "notes"]]);
});

test("the views are told only when the list changed", async () => {
  const { list, windows } = await threeWindows();
  let told = 0;
  list.onDidChange(() => told++);
  await list.refresh();
  await windows[2].write({ ...notes, cpu: 0.5, memory: 2 ** 30 });
  await list.refresh();
  assert.equal(told, 1);
});

test("a window dropped on a terminal goes before the terminal's window", async () => {
  const { list, names } = await threeWindows();
  await list.drop(list.row("three")!, list.row("two", 334900));
  assert.deepEqual(names(), ["notes", "lab", "work"]);
});

test("a window dropped below the list goes to the end", async () => {
  const { list, names } = await threeWindows();
  await list.drop(list.row("two")!, { kind: "newWindow" });
  assert.deepEqual(names(), ["notes", "work", "lab"]);
});

test("a terminal dropped on its window goes to the end of its window", async () => {
  const { list } = await threeWindows();
  await list.drop(list.row("two", 356249)!, list.row("two"));
  assert.deepEqual(list.row("two")?.window.terminals.map(({ pid }) => pid), [334900, 356249]);
});

test("a terminal dropped on another window, or below the list, stays where it is", async () => {
  const { list } = await threeWindows();
  await list.drop(list.row("two", 356249)!, list.row("one"));
  await list.drop(list.row("two", 356249)!, undefined);
  assert.deepEqual(list.row("two")?.window.terminals.map(({ pid }) => pid), [356249, 334900]);
});

test("a window collapsed in the list is collapsed in every window's list", async () => {
  const { list, windows } = await threeWindows();
  await list.setCollapsed("/home/me/code/lab", true);
  const other = windowList(windows[2]);
  await other.refresh();
  assert.deepEqual([list.collapsed("/home/me/code/lab"), other.collapsed("/home/me/code/lab")], [true, true]);
});

test("a terminal the list doesn't have has no row", async () => {
  const { list } = await threeWindows();
  assert.deepEqual([list.row("two", 1), list.row("four")], [undefined, undefined]);
});

test("another window sees a robot for Codex, a sparkle for Claude and a terminal for a shell, regardless of title", async () => {
  const { windows, list } = await threeWindows();
  await windows[1].write({
    ...lab,
    terminals: [{ pid: 114222, name: "bash", codex: true }, lab.terminals[0]!, { pid: 334900, name: "codex" }],
  });
  await list.refresh();
  assert.deepEqual([114222, 356249, 334900].map((pid) => display(list.row("two", pid)!).icon), ["robot", "sparkle", "terminal"]);
});

test("a window's row shows its CPU, one decimal under 10%, and its memory in GB, and a terminal's its folder's name", () => {
  const window = { ...lab, id: "two", key: "/home/me/code/lab" };
  const busy = { ...window, cpu: 12.6 };
  const terminal = { pid: 1, name: "pwsh", folder: "c:\\Users\\me\\work" };
  assert.deepEqual(
    [display({ kind: "window", window }), display({ kind: "window", window: busy }).description, display({ kind: "terminal", window, terminal })],
    [
      { label: "lab", description: "2.4% · 1.2 GB", tooltip: "/home/me/code/lab", icon: "vscode" },
      "13% · 1.2 GB",
      { label: "pwsh", description: "work", tooltip: "c:\\Users\\me\\work", icon: "terminal" },
    ],
  );
});
