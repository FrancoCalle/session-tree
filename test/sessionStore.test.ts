import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSessionRecord, filterSessions, sameProcess, SessionRecord } from "../src/sessionStore";

const rec = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  pid: 100,
  sessionId: "aaaaaaaa-0000-4000-8000-000000000001",
  cwd: "/work/proj",
  startedAt: 1000,
  kind: "interactive",
  entrypoint: "cli",
  ...over,
});

const alive = () => true;

test("parses a session record and keeps name and status", () => {
  const r = parseSessionRecord(
    JSON.stringify({ pid: 7, sessionId: "s1", cwd: "/w", startedAt: 5, kind: "interactive", entrypoint: "cli", name: "my-task", nameSource: "user", status: "idle" }),
  );
  assert.equal(r?.pid, 7);
  assert.equal(r?.name, "my-task");
  assert.equal(r?.status, "idle");
});

test("rejects text that is not JSON", () => {
  assert.equal(parseSessionRecord("{half written"), undefined);
});

test("rejects a record without a session id", () => {
  assert.equal(parseSessionRecord(JSON.stringify({ pid: 7, cwd: "/w" })), undefined);
});

test("drops sessions whose process is gone", () => {
  const out = filterSessions([rec({ pid: 1 }), rec({ pid: 2, sessionId: "other" })], {
    isAlive: (r) => r.pid === 2,
    showHelpers: false,
  });
  assert.deepEqual(out.map((r) => r.pid), [2]);
});

test("hides sdk-started helper sessions by default", () => {
  const out = filterSessions([rec({ entrypoint: "sdk-cli" })], { isAlive: alive, showHelpers: false });
  assert.equal(out.length, 0);
});

test("shows helper sessions when asked", () => {
  const out = filterSessions([rec({ entrypoint: "sdk-cli" })], { isAlive: alive, showHelpers: true });
  assert.equal(out.length, 1);
});

test("scope keeps sessions in the folder and its subfolders only", () => {
  const out = filterSessions(
    [
      rec({ pid: 1, sessionId: "a", cwd: "/work/proj" }),
      rec({ pid: 2, sessionId: "b", cwd: "/work/proj/sub" }),
      rec({ pid: 3, sessionId: "c", cwd: "/work/project-two" }),
    ],
    { isAlive: alive, showHelpers: false, scopeDirs: ["/work/proj"] },
  );
  assert.deepEqual(out.map((r) => r.sessionId), ["a", "b"]);
});

test("when two processes report the same session, keeps the newest", () => {
  const out = filterSessions(
    [rec({ pid: 1, startedAt: 10 }), rec({ pid: 2, startedAt: 20 })],
    { isAlive: alive, showHelpers: false },
  );
  assert.deepEqual(out.map((r) => r.pid), [2]);
});

test("keeps the process start marker so a reused pid can be told apart", () => {
  const r = parseSessionRecord(JSON.stringify({ pid: 7, sessionId: "s1", cwd: "/w", procStart: "114008" }));
  assert.equal(r?.procStart, "114008");
});

test("a record matches its process when the start markers agree", () => {
  assert.equal(sameProcess(rec({ procStart: "500" }), () => true, () => "500"), true);
});

test("a record whose pid now belongs to a different process is not alive", () => {
  assert.equal(sameProcess(rec({ procStart: "500" }), () => true, () => "999"), false);
});

test("a dead pid is not alive whatever the markers say", () => {
  assert.equal(sameProcess(rec({ procStart: "500" }), () => false, () => "500"), false);
});

test("without a start marker, a live pid is trusted", () => {
  assert.equal(sameProcess(rec(), () => true, () => "999"), true);
  assert.equal(sameProcess(rec({ procStart: "500" }), () => true, () => undefined), true);
});

import { isSpare } from "../src/sessionStore";

test("a background process with no job behind it is an idle spare", () => {
  assert.equal(isSpare(rec({ kind: "bg", jobId: "77778888" }), () => false), true);
});

test("a background process running a job is a real session", () => {
  assert.equal(isSpare(rec({ kind: "bg", jobId: "5f3c1a2b" }), (id) => id === "5f3c1a2b"), false);
});

test("the job is looked up by the record's job id, which can differ from the session id", () => {
  const seen: string[] = [];
  isSpare(rec({ kind: "bg", sessionId: "11112222-0000", jobId: "33334444" }), (id) => (seen.push(id), true));
  assert.deepEqual(seen, ["33334444"]);
});

test("terminal sessions are never spares", () => {
  assert.equal(isSpare(rec({ kind: "interactive" }), () => false), false);
});

test("keeps the job id and the parked marker from the record", () => {
  const r = parseSessionRecord(JSON.stringify({ pid: 7, sessionId: "s1", cwd: "/w", jobId: "j1", parkedJobId: "j2" }));
  assert.equal(r?.jobId, "j1");
  assert.equal(r?.parkedJobId, "j2");
});
