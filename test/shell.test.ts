import { test } from "node:test";
import assert from "node:assert/strict";
import { shellQuote, newCommand, forkCommand, resumeCommand, attachCommand, renameText, cleanName } from "../src/shell";
import { parsePpid, parseStartTime, findOwner } from "../src/procTree";

test("plain words are left unquoted", () => {
  assert.equal(shellQuote("my-task_1"), "my-task_1");
});

test("spaces and quotes are made safe for the shell", () => {
  assert.equal(shellQuote("it's a test"), `'it'\\''s a test'`);
});

test("shell metacharacters cannot escape the quotes", () => {
  assert.equal(shellQuote("a; rm -rf $HOME"), "'a; rm -rf $HOME'");
});

test("new session command carries the chosen id and name", () => {
  assert.equal(newCommand("claude", "id-1", "fix parser"), "claude --session-id id-1 -n 'fix parser'");
});

test("new session command without a name omits -n", () => {
  assert.equal(newCommand("claude", "id-1", ""), "claude --session-id id-1");
});

test("fork command resumes the parent under a new id", () => {
  assert.equal(
    forkCommand("claude", "parent-1", "child-1", "task (fork)"),
    "claude --resume parent-1 --fork-session --session-id child-1 -n 'task (fork)'",
  );
});

test("resume command reopens a closed session", () => {
  assert.equal(resumeCommand("claude", "id-9"), "claude --resume id-9");
});

test("names lose line breaks and surrounding spaces", () => {
  assert.equal(cleanName("  two\nlines\r\n "), "two lines");
});

test("rename text is the slash command with the cleaned name", () => {
  assert.equal(renameText(" new name\n"), "/rename new name");
});

test("reads the parent pid from a proc stat line", () => {
  assert.equal(parsePpid("4242 (claude) S 4100 4242 4100 34816 4242 4194304"), 4100);
});

test("reads the parent pid even when the process name has spaces and brackets", () => {
  assert.equal(parsePpid("4242 (my (odd) name) R 77 1 1"), 77);
});

test("unreadable stat text gives no parent", () => {
  assert.equal(parsePpid("garbage"), undefined);
});

test("finds the terminal whose shell is an ancestor of the session process", () => {
  const parents = new Map([[300, 200], [200, 100], [100, 1]]);
  assert.equal(findOwner(300, new Set([100, 555]), (p) => parents.get(p)), 100);
});

test("a session not started from any known terminal has no owner", () => {
  const parents = new Map([[300, 200], [200, 1]]);
  assert.equal(findOwner(300, new Set([100]), (p) => parents.get(p)), undefined);
});

test("a loop in the process chain does not hang", () => {
  const parents = new Map([[300, 200], [200, 300]]);
  assert.equal(findOwner(300, new Set([100]), (p) => parents.get(p)), undefined);
});

test("attach command opens a background session by the short form of its id", () => {
  assert.equal(attachCommand("claude", "55556666-0000-4000-8000-000000000000"), "claude attach 55556666");
});

test("reads the process start time from a proc stat line", () => {
  const stat = "33338 (2.1.333) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 114008 23 24";
  assert.equal(parseStartTime(stat), "114008");
});

test("unreadable stat text gives no start time", () => {
  assert.equal(parseStartTime("garbage"), undefined);
});

import { tmuxArgs, zellijArgs } from "../src/shell";

test("a new tmux window opens in the background, so tmux clients stay where they are", () => {
  assert.deepEqual(tmuxArgs.newWindow("/tmp/tmux-1000/default", "$2", "/work", "fix parser"), [
    "-S", "/tmp/tmux-1000/default", "new-window", "-d", "-P", "-F", "#{pane_id}\t#{window_index}", "-t", "$2:", "-c", "/work", "-n", "fix parser",
  ]);
});

test("tmux new window without a name lets tmux pick one", () => {
  assert.deepEqual(tmuxArgs.newWindow("/s", "$0", "/w", ""), ["-S", "/s", "new-window", "-d", "-P", "-F", "#{pane_id}\t#{window_index}", "-t", "$0:", "-c", "/w"]);
});

test("text is typed into a tmux pane literally, then Enter is pressed", () => {
  assert.deepEqual(tmuxArgs.typeLiteral("/s", "%3", "/rename a;b"), ["-S", "/s", "send-keys", "-t", "%3", "-l", "--", "/rename a;b"]);
  assert.deepEqual(tmuxArgs.pressEnter("/s", "%3"), ["-S", "/s", "send-keys", "-t", "%3", "Enter"]);
});

test("attaching from a terminal is a quoted shell line", () => {
  assert.equal(tmuxArgs.attachLine("/tmp/a b/sock", "$1"), "tmux -S '/tmp/a b/sock' attach-session -t '$1'");
  assert.equal(zellijArgs.attachLine("my-work"), "zellij attach my-work");
});

test("a new zellij pane in a named session runs the command with a shell left behind", () => {
  assert.deepEqual(zellijArgs.run("dev", "/work", "fix parser", "claude -n x"), [
    "--session", "dev", "run", "--cwd", "/work", "--name", "fix parser", "--", "bash", "-lc", "claude -n x; exec bash -l",
  ]);
});

test("text is typed into a chosen zellij pane", () => {
  assert.deepEqual(zellijArgs.writeChars("dev", "4", "/rename x\r"), [
    "--session", "dev", "action", "write-chars", "--pane-id", "4", "/rename x\r",
  ]);
});

test("a new tmux session starts detached in the folder and reports its first pane", () => {
  assert.deepEqual(tmuxArgs.newSession("/s", "fix parser", "/work"), [
    "-S", "/s", "new-session", "-d", "-P", "-F", "#{pane_id}\t#{window_index}", "-s", "fix parser", "-c", "/work",
  ]);
});

import { viewSessionName, parseNewPane } from "../src/shell";

test("a view session is named after the conversation, in characters tmux accepts", () => {
  assert.equal(viewSessionName("5f3c1a2b-8d4e-4c6f-9a7b-1e2d3c4b5a69"), "claude-view-5f3c1a2b");
  assert.equal(viewSessionName("a.b:c"), "claude-view-a_b_c");
});

test("a view tab attaches to its own session grouped with the conversation's tmux session", () => {
  assert.equal(
    tmuxArgs.viewLine("/tmp/tmux-1000/default", "$0", "claude-view-5f3c1a2b", "1", "%3"),
    "tmux -S /tmp/tmux-1000/default new-session -A -t '$0' -s claude-view-5f3c1a2b" +
      " \\; set-option destroy-unattached on" +
      " \\; select-window -t claude-view-5f3c1a2b:1" +
      " \\; select-pane -t '%3'",
  );
});

test("an already open view is pointed at the conversation's window and pane", () => {
  assert.deepEqual(tmuxArgs.focusView("/s", "claude-view-x", "2", "%7"), [
    ["-S", "/s", "select-window", "-t", "claude-view-x:2"],
    ["-S", "/s", "select-pane", "-t", "%7"],
  ]);
});

test("reads the pane and window a new tmux window or session reports", () => {
  assert.deepEqual(parseNewPane("%12\t3\n"), { paneId: "%12", windowIndex: "3" });
  assert.equal(parseNewPane(""), undefined);
  assert.equal(parseNewPane("garbage"), undefined);
});

test("attach uses only the program from the Claude command, since flags would break the subcommand", () => {
  assert.equal(attachCommand("claude --model haiku", "9999aaaa"), "claude attach 9999aaaa");
  assert.equal(attachCommand("/opt/bin/claude", "9999aaaa"), "/opt/bin/claude attach 9999aaaa");
});
