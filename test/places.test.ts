import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseEnviron,
  parseTmuxPanes,
  parseTmuxSessions,
  parseTmuxClients,
  parseZellijSessions,
  supportsPaneId,
  TMUX_PANES_FORMAT,
  TMUX_SESSIONS_FORMAT,
} from "../src/places";

const env = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\0") + "\0";

test("finds the tmux socket and pane a process runs in", () => {
  const e = parseEnviron(env({ HOME: "/h", TMUX: "/tmp/tmux-1000/default,624350,0", TMUX_PANE: "%3" }));
  assert.deepEqual(e.tmux, { socket: "/tmp/tmux-1000/default", pane: "%3" });
});

test("a socket path that contains commas is kept whole", () => {
  const e = parseEnviron(env({ TMUX: "/tmp/odd,dir/sock,99,1", TMUX_PANE: "%1" }));
  assert.equal(e.tmux?.socket, "/tmp/odd,dir/sock");
});

test("finds the zellij session and pane a process runs in", () => {
  const e = parseEnviron(env({ ZELLIJ: "0", ZELLIJ_SESSION_NAME: "dev", ZELLIJ_PANE_ID: "4" }));
  assert.deepEqual(e.zellij, { session: "dev", pane: "4" });
});

test("a process outside any multiplexer has neither", () => {
  const e = parseEnviron(env({ TERM_PROGRAM: "vscode" }));
  assert.equal(e.tmux, undefined);
  assert.equal(e.zellij, undefined);
});

test("a TMUX variable without a pane is ignored", () => {
  assert.equal(parseEnviron(env({ TMUX: "/tmp/s,1,0" })).tmux, undefined);
});

test("the tmux formats put free-text names last", () => {
  assert.match(TMUX_PANES_FORMAT, /#\{window_name\}$/);
  assert.match(TMUX_SESSIONS_FORMAT, /#\{session_name\}$/);
});

test("reads tmux panes, keeping tabs inside window names", () => {
  const out = "$0\t1\t%3\t4100\ted\titor\n$0\t0\t%0\t4000\tbash\n";
  const panes = parseTmuxPanes(out);
  assert.deepEqual(panes.get("%3"), { sessionId: "$0", windowIndex: "1", paneId: "%3", panePid: 4100, windowName: "ed\titor" });
  assert.equal(panes.get("%0")?.panePid, 4000);
});

test("reads tmux sessions, with spaces in the name", () => {
  const out = "$0\t1\t2\t/home/me\twork space\n$1\t0\t1\t/tmp\tscratch\n";
  assert.deepEqual(parseTmuxSessions(out), [
    { id: "$0", attached: true, windows: 2, path: "/home/me", name: "work space" },
    { id: "$1", attached: false, windows: 1, path: "/tmp", name: "scratch" },
  ]);
});

test("reads tmux clients", () => {
  assert.deepEqual(parseTmuxClients("624350\t/dev/pts/3\t$0\n"), [{ pid: 624350, tty: "/dev/pts/3", sessionId: "$0" }]);
});

test("malformed tmux lines are skipped", () => {
  assert.equal(parseTmuxPanes("garbage\n\n").size, 0);
  assert.equal(parseTmuxSessions("x\n").length, 0);
  assert.equal(parseTmuxClients("x\n").length, 0);
});

test("reads zellij sessions and leaves out exited ones", () => {
  const out = [
    "dev [Created 2h ago] (current)",
    "old-work [Created 3d ago] (EXITED - attach to resurrect)",
    "scratch [Created 5m ago]",
    "",
  ].join("\n");
  assert.deepEqual(parseZellijSessions(out), [
    { name: "dev", current: true },
    { name: "scratch", current: false },
  ]);
});

test("zellij's no-sessions message gives an empty list", () => {
  assert.deepEqual(parseZellijSessions("No active zellij sessions found.\n"), []);
});

test("detects whether zellij can type into a specific pane", () => {
  assert.equal(supportsPaneId("Usage: zellij action write-chars [OPTIONS] <CHARS>\n  -p, --pane-id <PANE_ID>"), true);
  assert.equal(supportsPaneId("Usage: zellij action write-chars <CHARS>"), false);
});

import { zellijClientSession } from "../src/places";

test("a zellij client started with attach names its session", () => {
  assert.equal(zellijClientSession(["zellij", "attach", "dev"]), "dev");
  assert.equal(zellijClientSession(["/usr/bin/zellij", "a", "dev"]), "dev");
  assert.equal(zellijClientSession(["zellij", "attach", "--create", "dev"]), "dev");
});

test("a zellij client started with --session names its session", () => {
  assert.equal(zellijClientSession(["zellij", "--session", "work"]), "work");
  assert.equal(zellijClientSession(["zellij", "-s", "work"]), "work");
});

test("other zellij processes name no session", () => {
  assert.equal(zellijClientSession(["zellij"]), undefined);
  assert.equal(zellijClientSession(["zellij", "--server", "/run/user/1000/zellij/0.41/work"]), undefined);
  assert.equal(zellijClientSession(["bash"]), undefined);
});

// ---------- the plugin's own view sessions ----------

import { firstMuxPlace } from "../src/places";
import { isViewSession } from "../src/shell";

test("a pane shown in one of the plugin's view sessions still belongs to the user's session", () => {
  // tmux lists a window shared by grouped sessions once per session; the view comes after "0".
  const viewFirst = "$1\t0\t%0\t123\tclaude\n$0\t0\t%0\t123\tclaude\n";
  const viewLast = "$0\t0\t%0\t123\tclaude\n$1\t0\t%0\t123\tclaude\n";
  for (const out of [viewFirst, viewLast]) assert.equal(parseTmuxPanes(out, (id) => id === "$1").get("%0")!.sessionId, "$0");
});

test("view sessions are recognised by name", () => {
  assert.equal(isViewSession("claude-view-7c8d9e0f"), true);
  assert.equal(isViewSession("0"), false);
  assert.equal(isViewSession("webapp-dev"), false);
});

test("new work for a conversation goes to the first tmux or zellij place it has, even after a background one", () => {
  const bg = { key: "background", kind: "background" };
  const tmux = { key: "tmux:/s:$2", kind: "tmux" };
  assert.equal(firstMuxPlace([bg, undefined, tmux]), tmux);
  assert.equal(firstMuxPlace([bg, undefined]), undefined);
});
