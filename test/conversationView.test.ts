import { test } from "node:test";
import assert from "node:assert/strict";
import { renderConversation } from "../src/conversationView";

const at = (sec: number) => new Date(Date.UTC(2026, 11, 5, 10, 0, sec)).toISOString();
const line = (o: object) => JSON.stringify(o) + "\n";
const user = (content: unknown, t: number, extra: object = {}) => line({ type: "user", timestamp: at(t), message: { content }, ...extra });
const asst = (content: object[], t: number, stop_reason: string | null = null) => line({ type: "assistant", timestamp: at(t), message: { content, stop_reason } });
const call = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const result = (id: string, is_error = false) => ({ type: "tool_result", tool_use_id: id, content: "…", is_error });
const ctx = { title: "try caching", statusLine: "closed · webapp", formatTime: (ms: number) => new Date(ms).toISOString().slice(11, 19) };

const twoTurns =
  user("Compare the cache designs.", 0) +
  asst([call("t1", "Read", { file_path: "/w/cache.py" })], 1, "tool_use") +
  user([result("t1")], 2) +
  asst([{ type: "text", text: "Reading the tests next." }], 3) +
  asst([call("t2", "Bash", { description: "Run cache tests" })], 4, "tool_use") +
  user([result("t2", true)], 5) +
  asst([{ type: "text", text: "## Result\nLRU wins." }], 6, "end_turn") +
  user("Now try write-through.", 20) +
  asst([{ type: "text", text: "Write-through is worse." }], 21, "end_turn");

test("each of your prompts starts a section, with Claude's steps and its reply under it", () => {
  const md = renderConversation(twoTurns, ctx);
  assert.match(md, /^# try caching\n\nclosed · webapp\n/);
  assert.match(md, /## You · 10:00:00\n\n> Compare the cache designs\.\n\n- `10:00:01` \*\*Read\*\* — \/w\/cache\.py\n- `10:00:03` 💬 Reading the tests next\.\n- `10:00:04` \*\*Bash\*\* — Run cache tests ✗ failed\n\n\*\*Claude:\*\*\n\n#### Result\nLRU wins\./);
  assert.match(md, /## You · 10:00:20\n\n> Now try write-through\.\n\n\*\*Claude:\*\*\n\nWrite-through is worse\./);
});

test("only the most recent turns are shown, saying how many are left out", () => {
  let text = "";
  for (let i = 0; i < 5; i++) text += user(`prompt ${i}`, i * 2) + asst([{ type: "text", text: `reply ${i}` }], i * 2 + 1, "end_turn");
  const md = renderConversation(text, { ...ctx, maxTurns: 2 });
  assert.doesNotMatch(md, /prompt 2/);
  assert.match(md, /prompt 3[\s\S]*prompt 4/);
  assert.match(md, /_3 earlier turns aren't shown\._/);
});

test("slash commands, shell lines, interruptions and background notices are labelled, not shown as your prompts", () => {
  const text =
    user("<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>ship it</command-args>", 0) +
    user("<local-command-stdout>Goal set</local-command-stdout>", 1) +
    user("<bash-input>git status</bash-input>", 2) +
    user("<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>", 3) +
    user([{ type: "text", text: "[Request interrupted by user]" }], 4) +
    user("<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Agent \"Map cache use\" finished</summary>\n</task-notification>", 5);
  const md = renderConversation(text, ctx);
  assert.match(md, /## \/goal ship it · 10:00:00/);
  assert.match(md, /- `10:00:02` \$ git status\n/);
  assert.match(md, /- `10:00:04` ⏹ Interrupted\n/);
  assert.match(md, /- `10:00:05` 🔔 Agent "Map cache use" finished\n/);
  assert.doesNotMatch(md, /Goal set|bash-stdout|local-command/);
});

test("a compaction is one line, not the long summary Claude carries on with", () => {
  const text = user("Fix it.", 0) + user("This session is being continued from a previous conversation… (long summary)", 1, { isCompactSummary: true }) + asst([{ type: "text", text: "Fixed." }], 2, "end_turn");
  const md = renderConversation(text, ctx);
  assert.match(md, /- `10:00:01` 🗜 Earlier conversation compacted\n/);
  assert.doesNotMatch(md, /long summary/);
});

test("Claude's own reminders are left out", () => {
  const md = renderConversation(user("Go.", 0) + user("<system-reminder>x</system-reminder>", 1, { isMeta: true }), ctx);
  assert.doesNotMatch(md, /system-reminder/);
});

test("a preview of part of a long transcript says so", () => {
  assert.match(renderConversation(twoTurns, { ...ctx, partial: true }), /_Showing the most recent part of a long transcript\._/);
});

test("an empty transcript says there's nothing yet", () => {
  assert.match(renderConversation("", ctx), /_No messages yet\._/);
});

test("pasted text is shown without the wrapper tags around it", () => {
  const md = renderConversation(user('<pasted_content id="858f">\nBuild a plugin.\n</pasted_content>\nPlease do this.', 0), ctx);
  assert.match(md, /> Build a plugin\.\n> Please do this\./);
  assert.doesNotMatch(md, /pasted_content/);
});
