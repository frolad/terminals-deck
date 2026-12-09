// What Claude Code's own files say about its running sessions. None of it is documented: if it changes, a terminal
// running Claude is shown as any other terminal.
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const TAIL = 64 * 1024; // the name is written again as the conversation goes on, so the end of the file has it

// The name Claude Code shows for a session, read from the end of its transcript: the name the user gave it, else
// the one Claude made up.
export function readSessionTitle(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, TAIL));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    let custom: string | undefined;
    let made: string | undefined;
    for (const line of tail.toString("utf8").split("\n")) {
      if (line.startsWith('{"type":"custom-title"')) custom = titleIn(line, "customTitle") ?? custom;
      else if (line.startsWith('{"type":"ai-title"')) made = titleIn(line, "aiTitle") ?? made;
    }
    return custom ?? made;
  } finally {
    closeSync(fd);
  }
}

function titleIn(line: string, key: string): string | undefined {
  const value = (jsonIn(line) as Record<string, unknown> | undefined)?.[key]; // the tail can start in the middle of a line
  return typeof value === "string" && value ? value : undefined;
}

// The shell each running Claude session was started in, by session id: its process's parent, the terminal's shell.
// Claude Code keeps a file per running session in ~/.claude/sessions, named by its process id. A file outlives a
// session killed without ending, and its id can pass to another process, so the process must have started when the
// file says: procStart is the start time in /proc/<pid>/stat.
type RunningSession = { pid: number; sessionId: string; procStart: string };

export function readAgentShells(dir: string, proc = "/proc"): Map<string, number> {
  const shells = new Map<string, number>();
  for (const name of filesIn(dir)) {
    const session = jsonIn(textIn(join(dir, name)) ?? "");
    if (!isRunningSession(session)) continue;
    // "356329 (claude) S 356249 ...": the fields after the name, which can hold spaces and brackets
    const stat = textIn(join(proc, String(session.pid), "stat"));
    const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields?.[19] === session.procStart) shells.set(session.sessionId, Number(fields[1]));
  }
  return shells;
}

function isRunningSession(value: unknown): value is RunningSession {
  const session = value as Partial<RunningSession> | null | undefined;
  return typeof session?.pid === "number" && typeof session.sessionId === "string" && typeof session.procStart === "string";
}

function filesIn(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
}

function textIn(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function jsonIn(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
