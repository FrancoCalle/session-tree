import { test } from "node:test";
import assert from "node:assert/strict";
import { arrange, countLabel, endedFromTail, firstTimestamp, parseMeta, subagentStatus, typeLabel } from "../src/subagents";

const line = (o: object) => JSON.stringify(o) + "\n";
const assistant = (content: object[], stop_reason: string | null = null) => line({ type: "assistant", message: { content, stop_reason } });
const user = (content: unknown, extra: object = {}) => line({ type: "user", message: { content }, ...extra });
const handback = { type: "tool_use", id: "h1", name: "SubagentHandback", input: { message: "## Summary\nAll done" } };
const bash = { type: "tool_use", id: "b1", name: "Bash", input: { command: "ls" } };

// ---------- meta ----------

test("reads what Claude Code records about a sub-agent", () => {
  const meta = parseMeta(JSON.stringify({ agentType: "Explore", description: "Map serving path", toolUseId: "toolu_1", finished: true, model: "opus" }));
  assert.equal(meta.agentType, "Explore");
  assert.equal(meta.description, "Map serving path");
  assert.equal(meta.toolUseId, "toolu_1");
  assert.equal(meta.finished, true);
});

test("an unreadable meta file gives an empty record rather than an error", () => {
  assert.deepEqual(parseMeta("{not json"), {});
});

// ---------- has it finished, from the end of its transcript ----------

test("a sub-agent that handed back its report has finished", () => {
  const tail = assistant([handback]) + user([{ type: "tool_result", tool_use_id: "h1", content: "ok" }]);
  assert.equal(endedFromTail(tail), true);
});

test("a sub-agent whose last reply ended its turn has finished (older versions had no handback)", () => {
  assert.equal(endedFromTail(assistant([bash], "tool_use") + user([{ type: "tool_result", tool_use_id: "b1" }]) + assistant([{ type: "text", text: "Report" }], "end_turn")), true);
});

test("a sub-agent waiting on a tool has not finished", () => {
  assert.equal(endedFromTail(assistant([bash], "tool_use")), false);
  assert.equal(endedFromTail(assistant([bash], "tool_use") + user([{ type: "tool_result", tool_use_id: "b1" }])), false);
});

test("a new instruction after a finished turn means it is working again", () => {
  assert.equal(endedFromTail(assistant([{ type: "text", text: "Done" }], "end_turn") + user("Now also check the tests")), false);
});

test("a cut-off first line of the tail is ignored", () => {
  const tail = '"stop_reason":null}}\n' + assistant([{ type: "text", text: "Report" }], "end_turn");
  assert.equal(endedFromTail(tail), true);
});

test("an empty transcript has not finished", () => {
  assert.equal(endedFromTail(""), false);
});

test("the start time is the first line's timestamp", () => {
  const head = line({ type: "user", timestamp: "2026-12-05T02:35:07.086Z" }) + line({ type: "user", timestamp: "2026-12-05T03:00:00Z" });
  assert.equal(firstTimestamp(head), Date.parse("2026-12-05T02:35:07.086Z"));
  assert.equal(firstTimestamp("garbage"), undefined);
});

// ---------- status ----------

const now = Date.parse("2026-12-05T12:00:00Z");
const minutesAgo = (m: number) => now - m * 60_000;

test("a sub-agent the user stopped is stopped", () => {
  assert.equal(subagentStatus({ meta: { stoppedByUser: true, finished: true }, ended: false, runningSince: minutesAgo(120), lastWrite: minutesAgo(1), now }), "stopped");
});

test("a sub-agent marked finished is done", () => {
  assert.equal(subagentStatus({ meta: { finished: true }, ended: false, runningSince: undefined, lastWrite: minutesAgo(600), now }), "done");
});

test("a sub-agent with no finished marker is done when its transcript ended", () => {
  assert.equal(subagentStatus({ meta: {}, ended: true, runningSince: undefined, lastWrite: minutesAgo(600), now }), "done");
});

test("an unfinished sub-agent of a closed conversation didn't finish", () => {
  assert.equal(subagentStatus({ meta: {}, ended: false, runningSince: undefined, lastWrite: minutesAgo(1), now }), "unfinished");
});

test("an unfinished sub-agent of an open conversation that wrote recently is running", () => {
  assert.equal(subagentStatus({ meta: {}, ended: false, runningSince: minutesAgo(120), lastWrite: minutesAgo(3), now }), "running");
});

test("a sub-agent that last wrote before the conversation's current process started didn't finish", () => {
  // e.g. one from an earlier session id of the conversation, weeks old
  assert.equal(subagentStatus({ meta: {}, ended: false, runningSince: minutesAgo(30), lastWrite: minutesAgo(60 * 24 * 53), now }), "unfinished");
});

test("an unfinished sub-agent of an open conversation that has gone quiet is reported as quiet", () => {
  assert.equal(subagentStatus({ meta: {}, ended: false, runningSince: minutesAgo(120), lastWrite: minutesAgo(25), now }), "quiet");
});

// ---------- listing ----------

const sa = (id: string, status: "running" | "quiet" | "done" | "stopped" | "unfinished", started: number) => ({ id, status, started });

test("running sub-agents come first, newest first, then the rest newest first", () => {
  const { shown } = arrange([sa("old-done", "done", 1), sa("run-old", "running", 2), sa("new-done", "done", 5), sa("run-new", "quiet", 4)], 10);
  assert.deepEqual(shown.map((s) => s.id), ["run-new", "run-old", "new-done", "old-done"]);
});

test("only the most recent finished ones are shown; older ones are kept aside", () => {
  const list = [1, 2, 3, 4, 5].map((n) => sa(`d${n}`, "done", n));
  const { shown, earlier } = arrange(list, 2);
  assert.deepEqual(shown.map((s) => s.id), ["d5", "d4"]);
  assert.deepEqual(earlier.map((s) => s.id), ["d3", "d2", "d1"]);
});

test("running sub-agents are never kept aside, however many there are", () => {
  const { shown, earlier } = arrange([sa("r1", "running", 1), sa("r2", "running", 2), sa("d", "done", 3)], 1);
  assert.deepEqual(shown.map((s) => s.id), ["r2", "r1", "d"]);
  assert.deepEqual(earlier, []);
});

test("the summary counts sub-agents in the same words their rows use", () => {
  const list = [sa("a", "running", 1), sa("b", "quiet", 1), sa("c", "done", 1), sa("d", "done", 1), sa("e", "stopped", 1), sa("f", "unfinished", 1)];
  assert.equal(countLabel(list), "2 running · 2 done · 1 stopped · 1 didn't finish");
  assert.equal(countLabel([sa("c", "done", 1)]), "1 done");
});

test("fork-type sub-agents are labelled as workers, so they are not mistaken for fork conversations", () => {
  assert.equal(typeLabel("fork"), "fork worker");
  assert.equal(typeLabel("Explore"), "Explore");
  assert.equal(typeLabel(undefined), "sub-agent");
});
