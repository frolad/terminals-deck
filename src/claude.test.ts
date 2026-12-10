import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { findTranscript, readAgentShells, readSessionTitle } from "./claude.ts";

const SESSION = "4e0f9a3c-1b2d-4c5e-8f60-7a8b9c0d1e2f";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "terminals-deck-claude-"));
  dirs.push(dir);
  return dir;
}

// A transcript with these lines, as Claude Code writes one line of JSON per entry.
function transcriptWith(lines: object[]): string {
  const path = join(tempDir(), `${SESSION}.jsonl`);
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return path;
}

test("a session is named as Claude Code names it: the name the user gave it, else the one Claude made up", () => {
  const named = transcriptWith([
    { type: "ai-title", aiTitle: "Checkout bug", sessionId: SESSION },
    { type: "user", message: { content: "hi" } },
    { type: "custom-title", customTitle: "checkout", sessionId: SESSION },
    { type: "ai-title", aiTitle: "Checkout bug, part 2", sessionId: SESSION },
  ]);
  const unnamed = transcriptWith([{ type: "ai-title", aiTitle: "Checkout bug", sessionId: SESSION }]);
  assert.deepEqual([readSessionTitle(named), readSessionTitle(unnamed)], ["checkout", "Checkout bug"]);
});

test("a session whose transcript isn't saved yet has no name", () => {
  assert.equal(readSessionTitle(join(tempDir(), `${SESSION}.jsonl`)), undefined);
});

test("a session's transcript is found in its project's folder, and none before Claude Code saves one", () => {
  const projects = tempDir();
  mkdirSync(join(projects, "-home-me-notes"));
  mkdirSync(join(projects, "-home-me-code-lab"));
  writeFileSync(join(projects, "-home-me-code-lab", `${SESSION}.jsonl`), "");
  assert.deepEqual(
    [findTranscript(projects, SESSION), findTranscript(projects, "c7301232-7e4a-4c4d-900c-ee98b43e250b"), findTranscript(join(projects, "none"), SESSION)],
    [join(projects, "-home-me-code-lab", `${SESSION}.jsonl`), undefined, undefined],
  );
});

// Claude Code's file for each running session, named by its process id, and those processes as /proc shows them.
function runningSessions(sessions: object[], stats: Record<number, string>) {
  const root = tempDir();
  mkdirSync(join(root, "sessions"));
  sessions.forEach((session, i) => writeFileSync(join(root, "sessions", `${i}.json`), JSON.stringify({ ...session, status: "busy", kind: "interactive" })));
  for (const [pid, stat] of Object.entries(stats)) {
    mkdirSync(join(root, "proc", pid), { recursive: true });
    writeFileSync(join(root, "proc", pid, "stat"), stat);
  }
  return { sessions: join(root, "sessions"), proc: join(root, "proc") };
}
const CLAUDE_STAT = "356329 (claude) S 356249 356329 356249 34844 356329 4194304 582575 5813515 0 18 4785 1452 4754 2079 20 0 34 0 1962191 75000000 50000\n";

test("a running Claude session's shell is its process's parent: the terminal it was started in", () => {
  const { sessions, proc } = runningSessions([{ pid: 356329, sessionId: SESSION, procStart: "1962191" }], { 356329: CLAUDE_STAT });
  assert.deepEqual(readAgentShells(sessions, proc), new Map([[SESSION, 356249]]));
});

test("a file a Claude session left behind gives no shell: its process is gone, or its id now belongs to a process started later", () => {
  const { sessions, proc } = runningSessions(
    [
      { pid: 1067, sessionId: "c7301232-7e4a-4c4d-900c-ee98b43e250b", procStart: "9092" },
      { pid: 356329, sessionId: SESSION, procStart: "9093" },
    ],
    { 356329: CLAUDE_STAT },
  );
  assert.deepEqual(readAgentShells(sessions, proc), new Map());
});

test("a file that isn't a running session's gives no shell, though its process runs: its id isn't text, or it isn't JSON", () => {
  const { sessions, proc } = runningSessions([{ pid: 356329, sessionId: 42, procStart: "1962191" }], { 356329: CLAUDE_STAT });
  writeFileSync(join(sessions, "broken.json"), "{");
  assert.deepEqual(readAgentShells(sessions, proc), new Map());
});
