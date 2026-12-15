import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { actionLink, sharedWindows, type WindowReport } from "./windows.ts";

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

const folder = () => mkdtemp(join(tmpdir(), "terminals-deck-"));

// Three windows open in one folder, each with its own handle on it.
async function threeWindows() {
  const dir = await folder();
  const windows = [sharedWindows(dir, "one"), sharedWindows(dir, "two"), sharedWindows(dir, "three")] as const;
  await Promise.all([windows[0].write(work), windows[1].write(lab), windows[2].write(notes)]);
  return { dir, windows, names: async (window = windows[0]) => (await window.list()).windows.map(({ name }) => name) };
}

test("a window lists itself and every other window that wrote its file, by name", async () => {
  const dir = await folder();
  const one = sharedWindows(dir, "one");
  const two = sharedWindows(dir, "two");
  await one.write(work);
  await two.write(lab);
  assert.deepEqual((await one.list()).windows, [
    { ...lab, id: "two", key: "/home/me/code/lab" },
    { ...work, id: "one", key: "c:\\Users\\me\\work" },
  ]);
});

test("a window that hasn't written its file yet judges the others by the folder's clock too, and removes none of them", async () => {
  const { dir } = await threeWindows();
  const written = new Date("2026-12-08T09:00:00Z"); // an hour behind this machine's clock
  for (const name of ["one", "two", "three"]) await utimes(join(dir, "windows", `${name}.json`), written, written);
  const listed = (await sharedWindows(dir, "four").list()).windows.map(({ id }) => id);
  assert.deepEqual([listed, (await readdir(join(dir, "windows"))).sort()], [["two", "three", "one"], ["one.json", "three.json", "two.json"]]);
});

test("a write that fails leaves no temporary file in the folder", async () => {
  const dir = await folder();
  await mkdir(join(dir, "windows", "one.json", "in-the-way"), { recursive: true }); // the window's file can't be replaced
  await assert.rejects(sharedWindows(dir, "one").write(work));
  assert.deepEqual(await readdir(join(dir, "windows")), ["one.json"]);
});

test("a window that closed isn't listed", async () => {
  const dir = await folder();
  const one = sharedWindows(dir, "one");
  const two = sharedWindows(dir, "two");
  await one.write(work);
  await two.write(lab);
  await two.remove();
  assert.deepEqual((await one.list()).windows.map(({ id }) => id), ["one"]);
});

// The folder's clock, from the times its files were written, judges which windows are open: the folder is on
// Windows, and WSL's clock can drift from Windows' after the machine sleeps.
test("a window that hasn't rewritten its file for 20 seconds, as the folder's clock tells, isn't listed", async () => {
  const { dir, windows } = await threeWindows();
  const written = new Date("2026-12-08T09:00:00Z"); // an hour behind this machine's clock
  const at = (seconds: number) => new Date(written.getTime() - seconds * 1000);
  await utimes(join(dir, "windows", "one.json"), written, written);
  await utimes(join(dir, "windows", "two.json"), at(5), at(5));
  await utimes(join(dir, "windows", "three.json"), at(21), at(21));
  assert.deepEqual((await windows[0].list()).windows.map(({ id }) => id), ["two", "one"]);
});

// Read in the folder itself: no list shows a file left by a window that crashed, but each would stay there for good.
test("the file of a window that stopped rewriting it is deleted", async () => {
  const dir = await folder();
  const one = sharedWindows(dir, "one");
  await one.write(work);
  await sharedWindows(dir, "two").write(lab);
  const old = new Date(Date.now() - 60_000);
  await utimes(join(dir, "windows", "two.json"), old, old);
  await one.list();
  assert.deepEqual(await readdir(join(dir, "windows")), ["one.json"]);
});

// Any program of the user's can write in the folder.
test("a file that isn't a window's is left out of the list", async () => {
  const dir = await folder();
  const one = sharedWindows(dir, "one");
  await one.write(work);
  await writeFile(join(dir, "windows", "half.json"), '{"link": "vscode://frolad.terminals-deck/?windowId=3", "na');
  await writeFile(join(dir, "windows", "other.json"), JSON.stringify({ name: "other", terminals: [{ pid: "1" }] }));
  assert.deepEqual((await one.list()).windows.map(({ id }) => id), ["one"]);
});

test("a window's panel counts are listed with it", async () => {
  const dir = await folder();
  const one = sharedWindows(dir, "one");
  await one.write({ ...work, panels: [{ title: "Slack", count: 3 }] });
  assert.deepEqual((await one.list()).windows[0]?.panels, [{ title: "Slack", count: 3 }]);
});

test("a file whose panel counts aren't numbers isn't a window's", async () => {
  const dir = await folder();
  const one = sharedWindows(dir, "one");
  await one.write(work);
  await writeFile(join(dir, "windows", "two.json"), JSON.stringify({ ...lab, panels: [{ title: "Slack", count: "3" }] }));
  assert.deepEqual((await one.list()).windows.map(({ id }) => id), ["one"]);
});

test("a window moved before another is listed before it, in every window", async () => {
  const { windows, names } = await threeWindows();
  await windows[2].moveWindow("c:\\Users\\me\\work", "/home/me/code/lab");
  assert.deepEqual(await names(windows[1]), ["work", "lab", "notes"]);
});

test("a window moved with nothing to go before goes to the end, and a window opened after goes after it", async () => {
  const { dir, windows, names } = await threeWindows();
  await windows[0].moveWindow("c:\\Users\\me\\work");
  await windows[1].moveWindow("/home/me/code/lab");
  await sharedWindows(dir, "four").write({ link: "vscode://frolad.terminals-deck/?windowId=4", name: "docs", folders: ["/home/me/docs"], terminals: [] });
  assert.deepEqual(await names(), ["notes", "work", "lab", "docs"]);
});

test("a window that closes keeps its place for when it opens again", async () => {
  const { windows, names } = await threeWindows();
  await windows[0].moveWindow("/home/me/notes", "/home/me/code/lab");
  await windows[2].remove();
  await windows[0].moveWindow("c:\\Users\\me\\work", "/home/me/code/lab");
  await windows[2].write(notes);
  assert.deepEqual(await names(), ["notes", "work", "lab"]);
});

test("a window dropped on itself stays where it is", async () => {
  const { windows, names } = await threeWindows();
  await windows[0].moveWindow("/home/me/code/lab", "/home/me/code/lab");
  assert.deepEqual(await names(), ["lab", "notes", "work"]);
});

test("a window that isn't open, or one that goes before a window that isn't, doesn't move", async () => {
  const { windows, names } = await threeWindows();
  await windows[0].moveWindow("/home/me/gone");
  await windows[0].moveWindow("/home/me/notes", "/home/me/gone");
  assert.deepEqual(await names(), ["lab", "notes", "work"]);
});

const debug = { pid: 430281, name: "JavaScript Debug Terminal" };
const terminalsOf = async (window: ReturnType<typeof sharedWindows>, key: string) =>
  (await window.list()).windows.find((each) => each.key === key)?.terminals.map(({ pid }) => pid);

test("a terminal moved before another of its window is listed before it, in every window", async () => {
  const { windows } = await threeWindows();
  await windows[1].write({ ...lab, terminals: [...lab.terminals, debug] });
  await windows[0].moveTerminal("/home/me/code/lab", 430281, 356249);
  assert.deepEqual(await terminalsOf(windows[2], "/home/me/code/lab"), [430281, 356249, 334900]);
});

test("a terminal opened after one was moved goes at the end", async () => {
  const { windows } = await threeWindows();
  await windows[1].moveTerminal("/home/me/code/lab", 356249);
  await windows[1].write({ ...lab, terminals: [debug, ...lab.terminals] });
  assert.deepEqual(await terminalsOf(windows[0], "/home/me/code/lab"), [334900, 356249, 430281]);
});

test("a terminal the window doesn't have, or one that goes before another window's, doesn't move", async () => {
  const { windows } = await threeWindows();
  await windows[0].write({ ...work, terminals: [debug] });
  await windows[0].moveTerminal("/home/me/code/lab", 430281);
  await windows[0].moveTerminal("/home/me/code/lab", 334900, 430281);
  assert.deepEqual(await terminalsOf(windows[0], "/home/me/code/lab"), [356249, 334900]);
});

test("a window collapsed in one window is collapsed in every window, until one expands it", async () => {
  const { windows } = await threeWindows();
  await windows[0].setCollapsed("/home/me/code/lab", true);
  const collapsed = (await windows[1].list()).collapsed;
  await windows[2].setCollapsed("/home/me/code/lab", false);
  assert.deepEqual([collapsed, (await windows[1].list()).collapsed], [["/home/me/code/lab"], []]);
});

test("a state file that isn't one leaves the list in its first order, with nothing collapsed", async () => {
  const { dir, windows } = await threeWindows();
  await writeFile(join(dir, "state.json"), JSON.stringify({ windows: "lab", terminals: [], collapsed: null }));
  const { windows: listed, collapsed } = await windows[0].list();
  assert.deepEqual([listed.map(({ name }) => name), collapsed], [["lab", "notes", "work"], []]);
});

test("windows with no folder each keep their own place", async () => {
  const { dir, windows, names } = await threeWindows();
  const empty = { link: "vscode://frolad.terminals-deck/?windowId=5", name: "Empty window", folders: [], terminals: [] };
  await sharedWindows(dir, "five").write(empty);
  await sharedWindows(dir, "six").write({ ...empty, link: "vscode://frolad.terminals-deck/?windowId=6" });
  const [first] = (await windows[0].list()).windows;
  await windows[0].moveWindow(first!.key);
  assert.deepEqual(await names(), ["Empty window", "lab", "notes", "work", "Empty window"]);
});

test("a window's action link is the window's own link, with the action as its path and its parameters after the window's, whole once VS Code decodes it", () => {
  const link = new URL(actionLink("vscode://frolad.terminals-deck/?windowId=7", "renameTerminal", { pid: "4002", name: "a&b c+50%" }));
  // vscode.Uri.parse decodes the query once before the window reads it.
  const read = new URLSearchParams(decodeURIComponent(link.search.slice(1)));
  assert.deepEqual([link.pathname, [...read]], ["/renameTerminal", [["windowId", "7"], ["pid", "4002"], ["name", "a&b c+50%"]]]);
});
