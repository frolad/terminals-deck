import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { panelBadge, panelRows, panelRunner, panelSettings, readContent, type PanelSetting } from "./panels.ts";

// A program run by the runtime the tests run on, with this script.
const script = (code: string) => [process.execPath, "-e", code];
// A program that prints this line, then keeps running.
const printing = (value: unknown) => script(`console.log(${JSON.stringify(JSON.stringify(value))}); setInterval(() => {}, 1000)`);

const runners: ReturnType<typeof panelRunner>[] = [];
afterEach(() => runners.splice(0).forEach((runner) => runner.dispose()));

// A runner showing these panels, whose programs run.
function shown(settings: PanelSetting[], now?: () => number) {
  const runner = panelRunner(now);
  runners.push(runner);
  runner.configure(settings);
  runner.setShown(true);
  return runner;
}

// What read gives, once it gives something.
function until<T>(runner: ReturnType<typeof panelRunner>, read: () => T | undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const value = read();
      if (value === undefined) return;
      done();
      resolve(value);
    };
    const listening = runner.onDidChange(check);
    const timer = setTimeout(() => (done(), reject(new Error("nothing came"))), 5_000);
    const done = () => (listening.dispose(), clearTimeout(timer));
    check();
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("the setting's panels: an entry without a title is left out, and a program runs every 5 seconds at most", () => {
  const settings = panelSettings([
    { title: "Slack", link: "slack://open", command: ["slack-unread", "--all"], every: 1 },
    { link: "https://mail.google.com" },
    { title: "Jira", command: [], badge: false },
    { title: "GitHub", badge: "no" },
    "Gmail",
  ]);
  assert.deepEqual(settings, [
    { title: "Slack", link: "slack://open", command: ["slack-unread", "--all"], every: 5 },
    { title: "Jira", every: 60, badge: false },
    { title: "GitHub", every: 60 },
  ]);
});

test("a line the program prints: an item without a label is left out, and a count that isn't a whole number isn't taken", () => {
  const line = JSON.stringify({ count: 1.5, items: [{ label: "#dev: build failed", description: "Ann", link: "slack://channel?team=T1&id=C2" }, { description: "Bob" }, "Eve"] });
  assert.deepEqual(readContent(line), { items: [{ label: "#dev: build failed", description: "Ann", link: "slack://channel?team=T1&id=C2" }] });
});

test("an item may hold items of its own, as a group, whose items without a label are left out too", () => {
  const line = JSON.stringify({ items: [{ label: "In Progress", description: "1", items: [{ label: "KIPP-1 Fix it", link: "https://x.example/KIPP-1" }, { description: "Bob" }] }, { label: "Empty", items: [] }] });
  assert.deepEqual(readContent(line), { items: [{ label: "In Progress", description: "1", items: [{ label: "KIPP-1 Fix it", link: "https://x.example/KIPP-1" }] }, { label: "Empty" }] });
});

test("a line's error shows under the panel, above its items, as a program that keeps running can't exit to report one", () => {
  const content = readContent(JSON.stringify({ error: "Jira answered 401", items: [{ label: "KIPP-1" }] }));
  const row = panelRows({ setting: { title: "Jira", every: 60 }, content: content! });
  assert.deepEqual(row.children, [
    { label: "Jira answered 401", tooltip: "Jira answered 401", icon: "error" },
    { label: "KIPP-1", tooltip: "KIPP-1" },
  ]);
});

test("a line that isn't a JSON object is no content", () => {
  assert.deepEqual(["[1, 2]", "3", "unread: 3"].map(readContent), [undefined, undefined, undefined]);
});

test("a panel's count is the number of its items when the program gives none", () => {
  const row = panelRows({ setting: { title: "Gmail", every: 60 }, content: { items: [{ label: "Invoice" }, { label: "Lunch?" }] } });
  assert.equal(row.description, "2");
});

test("a panel's rows hold a group's rows under it, and the count a program doesn't give counts the rows at the bottom", () => {
  const items = [
    { label: "In Progress", items: [{ label: "KIPP-1" }, { label: "KIPP-2" }] },
    { label: "To Do", description: "1", items: [{ label: "KIPP-3", link: "https://x.example/KIPP-3" }] },
  ];
  const row = panelRows({ setting: { title: "Jira", every: 60 }, content: { items } });
  assert.deepEqual(row, {
    label: "Jira",
    icon: "bell",
    description: "3",
    children: [
      { label: "In Progress", tooltip: "In Progress", children: [{ label: "KIPP-1", tooltip: "KIPP-1" }, { label: "KIPP-2", tooltip: "KIPP-2" }] },
      { label: "To Do", tooltip: "To Do", description: "1", children: [{ label: "KIPP-3", tooltip: "KIPP-3", link: "https://x.example/KIPP-3" }] },
    ],
  });
});

test("a program that keeps running updates its panel with each line, as it prints it", async () => {
  const runner = shown([
    {
      title: "Slack",
      command: script(`console.log('{"count": 1}'); setTimeout(() => console.log('{"count": 2}'), 300); setInterval(() => {}, 1000)`),
      every: 60,
    },
  ]);
  const seen: (number | undefined)[] = [];
  runner.onDidChange(() => seen.push(runner.panels()[0]!.content?.count));
  await until(runner, () => (seen.length === 2 ? true : undefined));
  assert.deepEqual(seen, [1, 2]);
});

test("a program that exits runs again after its seconds", async () => {
  const runner = shown([{ title: "Jira", command: script(`console.log('{"count": 4}')`), every: 0.1 }]);
  let runs = 0;
  runner.onDidChange(() => runs++);
  assert.equal(await until(runner, () => (runs === 2 ? runs : undefined)), 2);
});

test("refreshing a panel runs its program again at once", async () => {
  const runner = shown([{ title: "Jira", command: script(`console.log('{"count": 4}')`), every: 60 }]);
  let runs = 0;
  runner.onDidChange(() => runs++);
  await until(runner, () => (runs === 1 ? true : undefined));
  runner.refresh(0);
  assert.equal(await until(runner, () => (runs === 2 ? runs : undefined)), 2);
});

test("a line that isn't JSON shows as the panel's error, until one that is", async () => {
  const runner = shown([{ title: "Slack", command: script(`console.log("unread: 3"); setTimeout(() => console.log('{"count": 3}'), 300); setInterval(() => {}, 1000)`), every: 60 }]);
  const seen: unknown[] = [];
  runner.onDidChange(() => seen.push(runner.panels()[0]!.error ?? runner.panels()[0]!.content));
  await until(runner, () => (seen.length === 2 ? true : undefined));
  assert.deepEqual(seen, ["Not a line of JSON: unread: 3", { count: 3, items: [] }]);
});

test("a program that fails shows the last line it wrote to its errors", async () => {
  const runner = shown([{ title: "Slack", command: script(`console.error("calling Slack"); console.error("token expired"); process.exit(1)`), every: 60 }]);
  assert.equal(await until(runner, () => runner.panels()[0]!.error), "token expired");
});

test("a program that can't start shows why", async () => {
  const runner = shown([{ title: "Slack", command: ["/nonexistent/slack-unread"], every: 60 }]);
  const error = await until(runner, () => runner.panels()[0]!.error);
  assert.match(error, /^Can't run \/nonexistent\/slack-unread: /);
});

test("hiding the panels stops their programs, and what those started", async () => {
  const runner = shown([
    {
      title: "Slack",
      command: script(`
        const started = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        console.log(JSON.stringify({ items: [{ label: String(process.pid) }, { label: String(started.pid) }] }));
        setInterval(() => {}, 1000);
      `),
      every: 60,
    },
  ]);
  const pids = (await until(runner, () => runner.panels()[0]!.content)).items.map(({ label }) => Number(label));
  runner.setShown(false);
  for (let tries = 0; tries < 40 && pids.some(alive); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(pids.map(alive), [false, false]);
});

test("the counts are reported while the programs run, and for 2 minutes after they stop", async () => {
  let now = 0;
  const runner = shown([{ title: "Gmail", command: printing({ items: [{ label: "Invoice" }, { label: "Lunch?" }] }), every: 60 }], () => now);
  await until(runner, () => runner.panels()[0]!.content);
  runner.setShown(false);
  now = 120_000;
  const kept = runner.counts();
  now = 120_001;
  assert.deepEqual([kept, runner.counts()], [[{ title: "Gmail", count: 2 }], undefined]);
});

test("a panel whose badge is off reports no count, so that the side bar icon leaves it out", async () => {
  const runner = shown([
    { title: "Gmail", command: printing({ count: 2, items: [] }), every: 60 },
    { title: "Jira", command: printing({ count: 7, items: [] }), every: 60, badge: false },
  ]);
  await until(runner, () => (runner.panels().every((panel) => panel.content) ? true : undefined));
  assert.deepEqual(runner.counts(), [{ title: "Gmail", count: 2 }]);
});

test("a window that never showed its panels reports no counts", () => {
  const runner = panelRunner();
  runners.push(runner);
  runner.configure([{ title: "Gmail", every: 60 }]);
  assert.equal(runner.counts(), undefined);
});

test("the side bar icon's number is the counts' total, and the tooltip names the panels that have any", () => {
  const badge = panelBadge([
    { title: "Slack", count: 3 },
    { title: "Gmail", count: 0 },
    { title: "Jira", count: 2 },
  ]);
  assert.deepEqual(badge, { value: 5, tooltip: "Slack: 3, Jira: 2" });
});

test("the side bar icon shows no number for a total of 0", () => {
  assert.equal(panelBadge([{ title: "Gmail", count: 0 }]), undefined);
});

// A program may build its links from what it reads, such as a message's text.
test("a click opens only the panels' own links, and never a file or a VS Code command", async () => {
  const links = ["https://mail.google.com/mail/u/0/#inbox/1", "file:///etc/passwd", "command:workbench.action.reloadWindow", "C:\\Windows\\notepad.exe"];
  const runner = shown([{ title: "Gmail", link: "slack://open", command: printing({ items: links.map((link) => ({ label: link, link })) }), every: 60 }]);
  await until(runner, () => runner.panels()[0]!.content);
  assert.deepEqual(["slack://open", ...links, "https://elsewhere.example"].map(runner.opens), [true, true, false, false, false, false]);
});

test("a click opens a link in a group too", async () => {
  const runner = shown([{ title: "Jira", command: printing({ items: [{ label: "To Do", items: [{ label: "KIPP-3", link: "https://x.example/KIPP-3" }] }] }), every: 60 }]);
  await until(runner, () => runner.panels()[0]!.content);
  assert.equal(runner.opens("https://x.example/KIPP-3"), true);
});
