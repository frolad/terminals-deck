// A window's CPU and memory, from Linux's /proc.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// The ticks all cores have counted, from the first line of /proc/stat, which sums every core: user nice system idle
// iowait irq softirq steal guest guest_nice. guest and guest_nice are already counted inside user and nice, so the
// total stops at steal.
export function allTicks(procStat: string): number {
  return procStat.split("\n", 1)[0]!.trim().split(/\s+/).slice(1, 9).map(Number).reduce((sum, ticks) => sum + ticks, 0);
}

// A process's parent, the CPU time it has used, in ticks, when it started, which tells it from a later process given
// the same id, and the memory it holds, in bytes.
export type ProcessUse = { parent: number; ticks: number; start: string; memory: number; codexShell?: number };

// /proc/<pid>/stat counts resident memory in pages, which are 4 KiB in WSL.
const PAGE_BYTES = 4096;

// The fields of a /proc/<pid>/stat after the process's name, which can hold spaces and brackets: they start at the
// state (field 3), so parent (field 4) is [1] and start (field 22) is [19].
export function statFields(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

// Every process, from /proc/<pid>/stat: parent is field 4, user and system ticks 14 and 15, start 22, resident pages 24.
export async function readProcesses(proc = "/proc"): Promise<Map<number, ProcessUse>> {
  const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name));
  const stats = await Promise.all(pids.map((pid) => readFile(join(proc, pid, "stat"), "utf8").catch(() => undefined)));
  const processes = new Map<number, ProcessUse>();
  stats.forEach((stat, i) => {
    if (!stat) return;
    const fields = statFields(stat);
    // The terminal's shell leads the session (field 6), even with a launcher in between. Match the foreground
    // process group (fields 5 and 8) so background jobs and the Codex app server don't mark a terminal.
    const codex = stat.startsWith(`${pids[i]} (codex) `) && fields[2] === fields[5] && Number(fields[5]) > 0;
    processes.set(Number(pids[i]), {
      parent: Number(fields[1]),
      ticks: Number(fields[11]) + Number(fields[12]),
      start: fields[19]!,
      memory: Number(fields[21]) * PAGE_BYTES,
      ...(codex && { codexShell: Number(fields[3]) }),
    });
  });
  return processes;
}

// What the processes under roots use, the roots included: their memory, and their CPU as a share of all cores, the
// ticks they used since before out of allTicks, the ticks all cores counted since then. A process that started since
// before counts all its ticks.
export function treeUse(roots: number[], now: Map<number, ProcessUse>, before: Map<number, ProcessUse>, allTicks: number): { cpu: number; memory: number } {
  // Each process's children. Not Map.groupBy: it needs Node 21, and older VS Code runs Node 20.
  const children = new Map<number, number[]>();
  for (const [pid, { parent }] of now) {
    const siblings = children.get(parent);
    if (siblings) siblings.push(pid);
    else children.set(parent, [pid]);
  }
  const tree = new Set(roots.filter((pid) => now.has(pid)));
  for (const pid of tree) for (const child of children.get(pid) ?? []) tree.add(child);
  let ticks = 0;
  let memory = 0;
  for (const pid of tree) {
    const process = now.get(pid)!;
    const earlier = before.get(pid);
    ticks += process.ticks - (earlier?.start === process.start ? earlier.ticks : 0);
    memory += process.memory;
  }
  return { cpu: (100 * ticks) / allTicks, memory };
}
