import { test } from "node:test";
import assert from "node:assert/strict";
import { renderSubagent, toolSummary } from "../src/subagentView";

const at = (sec: number) => new Date(Date.UTC(2026, 11, 5, 2, 35, sec)).toISOString();
const line = (o: object) => JSON.stringify(o) + "\n";
const userMsg = (content: unknown, t: number, extra: object = {}) => line({ type: "user", timestamp: at(t), message: { content }, ...extra });
const asst = (content: object[], t: number, stop_reason: string | null = null) => line({ type: "assistant", timestamp: at(t), message: { content, stop_reason } });
const call = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const result = (id: string, is_error = false) => ({ type: "tool_result", tool_use_id: id, content: "…", is_error });

const ctx = (status: "running" | "done" | "stopped" | "unfinished" | "quiet" = "done") => ({
  conversationTitle: "api-refactor",
  status,
  formatTime: (ms: number) => new Date(ms).toISOString().slice(11, 19),
});

const explore =
  userMsg("Map the serving path.\nRead-only.", 0) +
  userMsg("<system-reminder>hand back</system-reminder>", 0, { isMeta: true }) +
  asst([{ type: "thinking", thinking: "hmm" }], 1) +
  asst([call("t1", "Bash", { command: "ls src", description: "List source files" })], 2, "tool_use") +
  userMsg([result("t1")], 3) +
  asst([call("t2", "Read", { file_path: "/w/serve.py" })], 4, "tool_use") +
  userMsg([result("t2", true)], 5) +
  asst([{ type: "text", text: "Checking the loader next." }], 6) +
  asst([call("h", "SubagentHandback", { message: "## Summary\nServing reads parquet." })], 7, "tool_use") +
  userMsg([result("h")], 8);

test("the task is the instruction the sub-agent was given", () => {
  const md = renderSubagent(explore, { agentType: "Explore", description: "Map serving path" }, ctx());
  assert.match(md, /## Task\n\n> Map the serving path\.\n> Read-only\./);
  assert.doesNotMatch(md, /system-reminder/);
});

test("each step is one line with its time, the tool, and what it was used on", () => {
  const md = renderSubagent(explore, { agentType: "Explore", description: "Map serving path" }, ctx());
  assert.match(md, /- `02:35:02` \*\*Bash\*\* — List source files\n/);
  assert.match(md, /- `02:35:04` \*\*Read\*\* — \/w\/serve\.py ✗ failed\n/);
  assert.match(md, /- `02:35:06` 💬 Checking the loader next\.\n/);
  assert.match(md, /## Steps \(3\)/);
  assert.doesNotMatch(md, /SubagentHandback/);
});

test("the report is what the sub-agent handed back", () => {
  const md = renderSubagent(explore, { agentType: "Explore", description: "Map serving path" }, ctx());
  assert.match(md, /## Report\n\n### Summary\nServing reads parquet\./);
});

test("the header names the sub-agent, its type, its conversation, its status and when it started", () => {
  const md = renderSubagent(explore, { agentType: "Explore", description: "Map serving path", model: "opus" }, ctx());
  assert.match(md, /^# Map serving path\n\nExplore sub-agent of \*\*api-refactor\*\* · done · started 02:35:00 · model opus\n/);
});

test("a fork worker's task is the call that started it, and the copied conversation before it is not listed", () => {
  const text =
    userMsg("Parent's first message", 0) +
    asst([call("p1", "Grep", { pattern: "parent work" })], 1, "tool_use") +
    userMsg([result("p1")], 2) +
    asst([call("toolu_fork", "Agent", { description: "Zhipu facts", subagent_type: "fork", prompt: "You are a fork. Only item 2." })], 3, "tool_use") +
    userMsg([{ type: "tool_result", tool_use_id: "toolu_fork", content: "Fork started — that fork is you." }], 4) +
    asst([call("w1", "WebSearch", { query: "Zhipu HKEX filing" })], 5, "tool_use");
  const md = renderSubagent(text, { agentType: "fork", description: "Zhipu facts", toolUseId: "toolu_fork" }, ctx("running"));
  assert.match(md, /## Task\n\n> You are a fork\. Only item 2\./);
  assert.doesNotMatch(md, /parent work/);
  assert.match(md, /\*\*WebSearch\*\* — Zhipu HKEX filing/);
  assert.match(md, /^fork worker sub-agent of/m);
});

test("an older sub-agent's report is its final reply, shown once", () => {
  const text =
    userMsg("Summarise the archive.", 0) +
    asst([call("t1", "Bash", { command: "ls" })], 1, "tool_use") +
    userMsg([result("t1")], 2) +
    asst([{ type: "text", text: "The archive has 3 files." }], 3, "end_turn");
  const md = renderSubagent(text, { agentType: "general-purpose", description: "Archive" }, ctx());
  assert.match(md, /## Report\n\nThe archive has 3 files\./);
  assert.equal(md.match(/The archive has 3 files/g)?.length, 1);
});

test("a running sub-agent has no report yet", () => {
  const text = userMsg("Do it.", 0) + asst([call("t1", "Bash", { command: "make" })], 1, "tool_use");
  const md = renderSubagent(text, { description: "Build" }, ctx("running"));
  assert.match(md, /## Report\n\n_Still working…_/);
});

test("a sub-agent that stopped before finishing says so instead of a report", () => {
  const text = userMsg("Do it.", 0) + asst([call("t1", "Bash", { command: "make" })], 1, "tool_use");
  assert.match(renderSubagent(text, { description: "Build" }, ctx("unfinished")), /## Report\n\n_No report: it stopped before finishing\._/);
});

test("an instruction sent to it while it worked is shown among the steps", () => {
  const text = userMsg("Do it.", 0) + asst([{ type: "text", text: "Done." }], 1, "end_turn") + userMsg("Also check tests", 2);
  assert.match(renderSubagent(text, { description: "x" }, ctx("running")), /- `02:35:02` 📨 Also check tests\n/);
});

// ---------- one-line tool summaries ----------

test("a shell command is described by its description, else its first line", () => {
  assert.equal(toolSummary("Bash", { command: "ls -la", description: "List files" }), "List files");
  assert.equal(toolSummary("Bash", { command: "cd /w &&\n  make test" }), "cd /w &&");
});

test("file tools show the file", () => {
  assert.equal(toolSummary("Read", { file_path: "/w/a.py" }), "/w/a.py");
  assert.equal(toolSummary("Edit", { file_path: "/w/b.py", old_string: "x" }), "/w/b.py");
});

test("searches show the pattern and where", () => {
  assert.equal(toolSummary("Grep", { pattern: "def main", path: "/w" }), "def main in /w");
  assert.equal(toolSummary("Glob", { pattern: "**/*.ts" }), "**/*.ts");
  assert.equal(toolSummary("WebFetch", { url: "https://example.com", prompt: "x" }), "https://example.com");
});

test("other tools show their first text argument", () => {
  assert.equal(toolSummary("SomeMcpTool", { limit: 5, query: "find me" }), "find me");
  assert.equal(toolSummary("NoArgs", {}), "");
});

test("long summaries are cut to one short line", () => {
  const s = toolSummary("Bash", { description: "x".repeat(300) });
  assert.equal(s.length, 140);
  assert.ok(s.endsWith("…"));
});

test("the report's own headings sit one level under Report, except inside code blocks", () => {
  const text =
    userMsg("Do it.", 0) +
    asst([call("h", "SubagentHandback", { message: "## Summary\nok\n```\n# a shell comment\n```\n### Detail" })], 1, "tool_use");
  const md = renderSubagent(text, { description: "x" }, ctx());
  assert.match(md, /## Report\n\n### Summary\nok\n```\n# a shell comment\n```\n#### Detail/);
});
