// Builds a made-up home folder for the end-to-end test: a Claude Code project with a running
// conversation (a stand-in process), its forks, a fork of a fork, a finished background job and
// a sub-agent, plus a stand-in `claude` command that only logs what it was asked to do.
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");

const line = (o) => JSON.stringify(o) + "\n";
const at = (min) => new Date(Date.UTC(2026, 0, 15, 9, min)).toISOString();

function buildFixture(work) {
  const home = path.join(work, "home");
  const claude = path.join(home, ".claude");
  const cwd = path.join(home, "code", "webapp");
  const project = path.join(claude, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  for (const d of [cwd, project, path.join(claude, "sessions"), path.join(claude, "jobs")]) fs.mkdirSync(d, { recursive: true });

  // Fixed made-up ids: transcripts written in the same millisecond are ordered by id, so the
  // expected order of forks (oldest first) must not depend on random ids.
  const ids = {
    master: "1a1a1a1a-0000-4000-8000-000000000001",
    sdk: "2b2b2b2b-0000-4000-8000-000000000002",
    deeper: "3c3c3c3c-0000-4000-8000-000000000003",
    oldApi: "4d4d4d4d-0000-4000-8000-000000000004",
  };
  const transcript = (key, title, prompt, reply, parent) => {
    const id = ids[key];
    let text = "";
    if (parent) text += line({ type: "derived-from", v: 1, sessionId: id, sessions: [{ type: "claude_code_session", id: ids[parent], via: "fork" }] });
    text += line({ type: "user", timestamp: at(0), message: { content: prompt } });
    text += line({ type: "assistant", timestamp: at(1), message: { content: [{ type: "tool_use", id: `t-${key}`, name: "Read", input: { file_path: `${cwd}/checkout.ts` } }], stop_reason: "tool_use" } });
    text += line({ type: "user", timestamp: at(2), message: { content: [{ type: "tool_result", tool_use_id: `t-${key}`, content: "…" }] } });
    text += line({ type: "assistant", timestamp: at(3), message: { content: [{ type: "text", text: reply }], stop_reason: "end_turn" } });
    text += line({ type: "custom-title", customTitle: title, sessionId: id });
    fs.writeFileSync(path.join(project, `${id}.jsonl`), text);
  };
  // Written oldest first: forks are listed oldest first.
  transcript("master", "checkout-refactor", "Refactor the checkout flow.", "The checkout flow is refactored.");
  transcript("sdk", "try-new-sdk", "Try the new payments SDK.", "The new SDK works.", "master");
  transcript("deeper", "try-new-sdk, deeper", "Go further with the SDK.", "Done.", "sdk");
  transcript("oldApi", "keep-old-api", "Keep the old API working.", "The old API still works.", "master");

  // Per-session folders Claude Code keeps, which a delete moves too.
  for (const key of ["sdk", "deeper"]) {
    for (const sub of ["file-history", "session-env", "tasks"]) {
      fs.mkdirSync(path.join(claude, sub, ids[key]), { recursive: true });
      fs.writeFileSync(path.join(claude, sub, ids[key], "x"), key);
    }
  }

  // A finished sub-agent of the running conversation.
  const subDir = path.join(project, ids.master, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "agent-a1.meta.json"), JSON.stringify({ agentType: "Explore", description: "Map the payment flow", finished: true }));
  fs.writeFileSync(
    path.join(subDir, "agent-a1.jsonl"),
    line({ type: "user", timestamp: at(4), message: { content: "Find where payments are handled." } }) +
      line({ type: "assistant", timestamp: at(5), message: { content: [{ type: "tool_use", id: "s1", name: "Grep", input: { pattern: "charge" } }], stop_reason: "tool_use" } }) +
      line({ type: "user", timestamp: at(6), message: { content: [{ type: "tool_result", tool_use_id: "s1", content: "checkout.ts" }] } }) +
      line({ type: "assistant", timestamp: at(7), message: { content: [{ type: "tool_use", id: "s2", name: "SubagentHandback", input: { message: "Payments go through checkout.ts." } }], stop_reason: "tool_use" } }),
  );

  // keep-old-api ran as a background job that has finished: deleting it also runs `claude rm`.
  const job = ids.oldApi.slice(0, 8);
  fs.mkdirSync(path.join(claude, "jobs", job));
  fs.writeFileSync(path.join(claude, "jobs", job, "state.json"), JSON.stringify({ sessionId: ids.oldApi, state: "done" }));

  // The master "runs": a stand-in process (reparented to init, so it is reaped when stopped) with a session record.
  const pid = Number(execSync("setsid sleep 900 > /dev/null 2>&1 < /dev/null & echo $!", { shell: "/bin/sh" }).toString().trim());
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const procStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  fs.writeFileSync(
    path.join(claude, "sessions", `${pid}.json`),
    JSON.stringify({ pid, sessionId: ids.master, cwd, startedAt: Date.now(), kind: "interactive", entrypoint: "cli", name: "checkout-refactor", status: "idle", procStart }),
  );

  const fakeClaude = path.join(work, "fake-claude");
  const calls = path.join(work, "claude-calls.log");
  fs.writeFileSync(fakeClaude, `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\n`);
  fs.chmodSync(fakeClaude, 0o755);

  return { home, claude, cwd, project, ids, pid, job, fakeClaude, calls };
}

module.exports = { buildFixture };
