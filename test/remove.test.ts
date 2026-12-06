import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isSessionId, jobsFor, listTrash, moveToTrash, restoreFromTrash, sessionPaths, stopActions } from "../src/remove";

const ID = "5f3c1a2b-8d4e-4c6f-9a7b-1e2d3c4b5a69";

// ---------- what belongs to a session ----------

test("only real session ids are accepted, so a path can never be built from anything else", () => {
  assert.equal(isSessionId(ID), true);
  assert.equal(isSessionId("../../etc"), false);
  assert.equal(isSessionId(""), false);
  assert.equal(isSessionId(ID + "/x"), false);
});

test("a session's data is its transcript, its folder, and its history, env and task folders", () => {
  const exists = new Set([
    `/c/projects/-w/${ID}.jsonl`,
    `/c/projects/-w/${ID}`,
    `/c/file-history/${ID}`,
    `/c/session-env/${ID}`,
    `/c/tasks/${ID}`,
  ]);
  assert.deepEqual(sessionPaths("/c", ["/c/projects/-w", "/c/projects/-other"], ID, (p) => exists.has(p)), [...exists]);
});

test("nothing is listed for something that isn't a session id", () => {
  assert.deepEqual(sessionPaths("/c", ["/c/projects/-w"], "..", () => true), []);
});

test("background jobs are found by the session they run or resume", () => {
  const jobs = [
    { short: "5f3c1a2b", sessionId: ID },
    { short: "aaaa1111", sessionId: "x", resumeSessionId: "older-id" },
    { short: "bbbb2222", sessionId: "unrelated" },
  ];
  assert.deepEqual(jobsFor([ID, "older-id"], jobs), ["5f3c1a2b", "aaaa1111"]);
});

// ---------- stopping ----------

test("a background session is stopped through Claude Code; any other is sent a terminate signal", () => {
  assert.deepEqual(
    stopActions([
      { pid: 10, kind: "bg", jobId: "5f3c1a2b", sessionId: ID },
      { pid: 11, kind: "bg", sessionId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" },
      { pid: 12, kind: "interactive", sessionId: "x" },
    ]),
    [
      { kind: "job", short: "5f3c1a2b" },
      { kind: "job", short: "a1b2c3d4" },
      { kind: "signal", pid: 12 },
    ],
  );
});

// ---------- trash ----------

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cs-trash-"));
  const claude = path.join(root, "claude");
  const proj = path.join(claude, "projects", "-w");
  fs.mkdirSync(path.join(proj, ID, "subagents"), { recursive: true });
  fs.writeFileSync(path.join(proj, `${ID}.jsonl`), '{"type":"user"}\n');
  fs.writeFileSync(path.join(proj, ID, "subagents", "agent-a.jsonl"), "{}\n");
  fs.mkdirSync(path.join(claude, "file-history", ID), { recursive: true });
  fs.writeFileSync(path.join(claude, "file-history", ID, "v1"), "old");
  return { root, claude, proj, trash: path.join(root, "trash") };
}

test("deleting moves a session's files into the trash and records where they came from", async () => {
  const s = sandbox();
  const paths = [path.join(s.proj, `${ID}.jsonl`), path.join(s.proj, ID), path.join(s.claude, "file-history", ID)];
  const entry = await moveToTrash(s.trash, ["try caching"], [ID], paths, new Date("2026-12-05T12:00:00Z"));
  for (const p of paths) assert.equal(fs.existsSync(p), false);
  assert.deepEqual(entry.manifest.titles, ["try caching"]);
  assert.deepEqual(entry.manifest.items.map((i) => i.from), paths);
  for (const i of entry.manifest.items) assert.equal(fs.existsSync(i.to), true);
  assert.ok(fs.existsSync(path.join(entry.dir, "manifest.json")));
});

test("undo puts every file back where it was and empties that trash entry", async () => {
  const s = sandbox();
  const paths = [path.join(s.proj, `${ID}.jsonl`), path.join(s.proj, ID)];
  const entry = await moveToTrash(s.trash, ["x"], [ID], paths);
  const r = await restoreFromTrash(entry.dir);
  assert.deepEqual(r.skipped, []);
  assert.equal(fs.readFileSync(path.join(s.proj, `${ID}.jsonl`), "utf8"), '{"type":"user"}\n');
  assert.ok(fs.existsSync(path.join(s.proj, ID, "subagents", "agent-a.jsonl")));
  assert.equal(fs.existsSync(entry.dir), false);
});

test("undo never overwrites a file that has reappeared in the meantime", async () => {
  const s = sandbox();
  const file = path.join(s.proj, `${ID}.jsonl`);
  const entry = await moveToTrash(s.trash, ["x"], [ID], [file]);
  fs.writeFileSync(file, "new");
  const r = await restoreFromTrash(entry.dir);
  assert.deepEqual(r.skipped, [file]);
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  assert.ok(fs.existsSync(entry.dir), "the trash entry is kept while something in it couldn't be restored");
});

test("the trash lists what was deleted, newest first", async () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.root, "a"), "a");
  fs.writeFileSync(path.join(s.root, "b"), "b");
  await moveToTrash(s.trash, ["older"], [ID], [path.join(s.root, "a")], new Date("2026-12-01T00:00:00Z"));
  await moveToTrash(s.trash, ["newer"], [ID], [path.join(s.root, "b")], new Date("2026-12-05T00:00:00Z"));
  assert.deepEqual((await listTrash(s.trash)).map((e) => e.manifest.titles[0]), ["newer", "older"]);
  assert.deepEqual(await listTrash(path.join(s.root, "no-trash-yet")), []);
});

test("if a file can't be moved, the files already moved are put back and nothing is left half-deleted", async () => {
  const s = sandbox();
  const ok = path.join(s.proj, `${ID}.jsonl`);
  await assert.rejects(moveToTrash(s.trash, ["x"], [ID], [ok, path.join(s.root, "does-not-exist")]));
  assert.equal(fs.existsSync(ok), true);
});
