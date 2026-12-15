import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { allTicks, readProcesses, treeUse, type ProcessUse } from "./processes.ts";

test("all cores' ticks are the summed cpu line's, up to steal", () => {
  // user nice system idle iowait irq softirq steal guest guest_nice, then a core's line, which isn't counted again.
  const stat = "cpu  100 5 50 800 50 3 2 1 40 4\ncpu0 9 9 9 9 9 0 0 0 0 0\nintr 1 2 3\n";
  assert.equal(allTicks(stat), 1011);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A /proc with these processes' stat files; a process given no stat ended while /proc was read.
function procWith(stats: Record<number, string | undefined>): string {
  const proc = mkdtempSync(join(tmpdir(), "terminals-deck-proc-"));
  dirs.push(proc);
  for (const [pid, stat] of Object.entries(stats)) {
    mkdirSync(join(proc, pid));
    if (stat) writeFileSync(join(proc, pid, "stat"), stat);
  }
  return proc;
}

// This machine's: a VS Code window's extension host, which VS Code names MainThread.
const EXTENSION_HOST_STAT =
  "552332 (MainThread) S 553 542 542 34816 542 4194304 1339100 1219156 0 0 2136 3436 515 2343 20 0 12 0 2753083 19320619008 121914 18446744073709551615 7655424 52430497 140737035118976 0 0 0 0 16781312 83458 0 0 0 17 18 0 0 0 0 0 112735664 112907360 1047719936 140737035121814 140737035122070 140737035122070 140737035128746 0\n";

const EXTENSION_HOST = new Map([[552332, { parent: 553, ticks: 2136 + 3436, start: "2753083", memory: 121914 * 4096 }]]);

test("a process's parent, CPU time, start and memory come from its stat file: user and system ticks, resident pages of 4 KiB", async () => {
  assert.deepEqual(await readProcesses(procWith({ 552332: EXTENSION_HOST_STAT })), EXTENSION_HOST);
});

test("a process that ended while /proc was read is left out", async () => {
  assert.deepEqual(await readProcesses(procWith({ 552332: EXTENSION_HOST_STAT, 552588: undefined })), EXTENSION_HOST);
});

test("only foreground Codex identifies its terminal's shell, even when a launcher is its parent", async () => {
  const processes = await readProcesses(procWith({
    707177: "707177 (codex) S 114222 707177 114222 34826 707177 0 0 0 0 0 1 2 0 0 20 0 1 0 100 4096 1",
    123872: "123872 (codex) S 115105 123872 123872 0 -1 0 0 0 0 0 1 2 0 0 20 0 1 0 100 4096 1",
    408: "408 (codex) S 407 408 407 34827 407 0 0 0 0 0 1 2 0 0 20 0 1 0 100 4096 1",
    508: "508 (codex) S 507 507 506 34828 507 0 0 0 0 0 1 2 0 0 20 0 1 0 100 4096 1",
    509: "509 (codex-code-mode) S 508 507 506 34828 507 0 0 0 0 0 1 2 0 0 20 0 1 0 100 4096 1",
  }));
  assert.deepEqual([707177, 123872, 408, 508, 509].map((pid) => processes.get(pid)?.codexShell), [114222, undefined, undefined, 506, undefined]);
});

// A VS Code window's processes on this machine, with their parents: the server all windows share (553), its terminals'
// process (684), the window's extension host and the tsc it started, and a terminal's shell with Claude in it.
const use = (parent: number, ticks: number, memory: number, start = "1"): ProcessUse => ({ parent, ticks, start, memory });
const before = new Map([
  [553, use(542, 9000, 128220 * 1024)],
  [684, use(553, 12000, 18639 * 4096)],
  [552332, use(553, 5000, 121914 * 4096)],
  [552588, use(552332, 40, 14581 * 4096)],
  [356249, use(684, 1, 1408 * 4096)],
  [356329, use(356249, 7900, 69433 * 4096)],
]);

test("a window's memory is what its extension host, its terminals' shells and everything under them hold", () => {
  assert.equal(treeUse([552332, 356249], before, before, 2000).memory, (121914 + 14581 + 1408 + 69433) * 4096);
});

test("a window's CPU is the share of all cores its processes used since the last reading", () => {
  // 20 cores counted 2000 ticks in a second; the window's processes used 30 + 10 + 20 of them, the shared ones 100.
  const now = new Map(before);
  now.set(552332, use(553, 5030, 121914 * 4096));
  now.set(552588, use(552332, 50, 14581 * 4096));
  now.set(356329, use(356249, 7920, 69433 * 4096));
  now.set(684, use(553, 12100, 18639 * 4096));
  assert.equal(treeUse([552332, 356249], now, before, 2000).cpu, 3);
});

test("a process started since the last reading counts all its CPU time, including one given a gone process's id", () => {
  // tsc restarted under the same id with 20 ticks; Claude started with 40.
  const now = new Map(before);
  now.set(552588, use(552332, 20, 14581 * 4096, "2"));
  now.delete(356329);
  now.set(356400, use(356249, 40, 69433 * 4096));
  assert.equal(treeUse([552332, 356249], now, before, 2000).cpu, 3);
});
