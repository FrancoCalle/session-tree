import { test } from "node:test";
import assert from "node:assert/strict";
import { parentFromDerivedLine, parentsFromDerivedLine, projectSlug } from "../src/lineage";

const derived = (self: string, sessions: Array<{ id: string; via: string }>) =>
  JSON.stringify({ type: "derived-from", v: 1, sessionId: self, sessions: sessions.map((s) => ({ type: "claude_code_session", ...s })) });

test("a fork's parent is the session it was forked from", () => {
  const line = derived("child", [
    { id: "launcher", via: "subprocess" },
    { id: "parent", via: "fork" },
    { id: "launcher", via: "subprocess" },
  ]);
  assert.equal(parentFromDerivedLine(line), "parent");
});

test("a fork of a fork reports its direct parent, not the oldest ancestor", () => {
  const line = derived("grandchild", [
    { id: "root", via: "fork" },
    { id: "middle", via: "fork" },
    { id: "launcher", via: "subprocess" },
  ]);
  assert.equal(parentFromDerivedLine(line), "middle");
});

test("a fork started in the background from another conversation is a fork of that one", () => {
  // f2 was forked (in the background) from f1, itself a background fork of m2, which m1 moved to.
  const line = derived("f2", [
    { id: "m1", via: "fork" },
    { id: "m2", via: "background" },
    { id: "f1", via: "background" },
  ]);
  assert.equal(parentFromDerivedLine(line), "f1");
});

test("all the conversations a fork descends from are known, nearest first, for when the nearest is gone", () => {
  const line = derived("f2", [
    { id: "launcher", via: "subprocess" },
    { id: "m1", via: "fork" },
    { id: "m2", via: "background" },
    { id: "f1", via: "background" },
    { id: "f2", via: "resume" },
  ]);
  assert.deepEqual(parentsFromDerivedLine(line), ["f1", "m2", "m1"]);
});

test("a resumed session has no parent", () => {
  assert.equal(parentFromDerivedLine(derived("self", [{ id: "self", via: "resume" }])), undefined);
});

test("a session launched from another session is not a fork of it", () => {
  assert.equal(parentFromDerivedLine(derived("self", [{ id: "launcher", via: "subprocess" }])), undefined);
});

test("a damaged line gives no parent", () => {
  assert.equal(parentFromDerivedLine('{"type":"derived-from","sess'), undefined);
});

test("project folder name replaces every non-alphanumeric character with a dash", () => {
  assert.equal(projectSlug("/home/someone/.tool-x/observer_sessions"), "-home-someone--tool-x-observer-sessions");
});

import { forkParentFromArgv } from "../src/lineage";

test("a running fork names its parent on its command line", () => {
  assert.equal(forkParentFromArgv(["claude", "--resume", "p-1", "--fork-session", "--session-id", "c-1"]), "p-1");
  assert.equal(forkParentFromArgv(["claude", "--fork-session", "-r", "p-1"]), "p-1");
  assert.equal(forkParentFromArgv(["claude", "--resume=p-1", "--fork-session"]), "p-1");
});

test("resuming without forking is not a fork", () => {
  assert.equal(forkParentFromArgv(["claude", "--resume", "p-1"]), undefined);
});

test("a fork of the latest conversation names no parent", () => {
  assert.equal(forkParentFromArgv(["claude", "--continue", "--fork-session"]), undefined);
  assert.equal(forkParentFromArgv(["claude", "--resume", "--fork-session"]), undefined);
});

import { scanLinkLines } from "../src/lineage";

test("finds the continued-in line anywhere in a transcript", () => {
  const text = [
    '{"type":"derived-from","v":1,"sessionId":"me","sessions":[{"id":"p","via":"fork"}]}',
    '{"type":"user","message":"hello"}',
    '{"type":"continued-in","timestamp":"t","sessionId":"me","continuedInSessionId":"next"}',
    "",
  ].join("\n");
  assert.deepEqual(scanLinkLines(text), { forkParent: "p", continuedIn: "next", derivedSeen: true });
});

test("only the first derived-from line says what the conversation came from", () => {
  const text = [
    '{"type":"derived-from","v":1,"sessionId":"me","sessions":[{"id":"p","via":"fork"}]}',
    '{"type":"derived-from","v":1,"sessionId":"me","sessions":[{"id":"me","via":"resume"}]}',
    "",
  ].join("\n");
  assert.equal(scanLinkLines(text).forkParent, "p");
});

test("the latest continued-in wins", () => {
  const text = [
    '{"type":"continued-in","sessionId":"me","continuedInSessionId":"one"}',
    '{"type":"continued-in","sessionId":"me","continuedInSessionId":"two"}',
    "",
  ].join("\n");
  assert.equal(scanLinkLines(text).continuedIn, "two");
});

test("a text with no link lines reports nothing", () => {
  assert.deepEqual(scanLinkLines('{"type":"user"}\n'), { forkParent: undefined, continuedIn: undefined, derivedSeen: false });
});

// ---------- reading transcripts from disk ----------

import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { LinkScanner } from "../src/lineage";

const S1 = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

function bigTranscript(dir: string, id: string, megabytes: number, tail = ""): string {
  const file = nodePath.join(dir, `${id}.jsonl`);
  const filler = JSON.stringify({ type: "assistant", message: { content: "x".repeat(1000) } }) + "\n";
  const parts = ['{"type":"derived-from","v":1,"sessionId":"' + id + '","sessions":[{"id":"parent-1","via":"fork"}]}\n'];
  for (let n = 0; n < megabytes * 1000; n++) parts.push(filler);
  if (tail) parts.push(tail);
  fs.writeFileSync(file, parts.join(""));
  return file;
}

test("a large transcript is read only at its start and end the first time, and its links are found", async () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "cs-links-"));
  bigTranscript(dir, S1, 6, '{"type":"continued-in","sessionId":"' + S1 + '","continuedInSessionId":"next-1"}\n');
  const scanner = new LinkScanner();
  const links = await scanner.scan([dir]);
  assert.equal(links.get(S1)?.forkParent, "parent-1");
  assert.equal(links.get(S1)?.continuedIn, "next-1");
  assert.ok(scanner.bytesRead < 3 << 20, `read ${scanner.bytesRead} bytes`);
});

test("lines added after the first read are still read", async () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "cs-links-"));
  const file = bigTranscript(dir, S1, 6);
  const scanner = new LinkScanner();
  assert.equal((await scanner.scan([dir])).get(S1)?.continuedIn, undefined);
  fs.appendFileSync(file, '{"type":"continued-in","sessionId":"' + S1 + '","continuedInSessionId":"next-2"}\n');
  assert.equal((await scanner.scan([dir])).get(S1)?.continuedIn, "next-2");
});

test("a small transcript is read whole", async () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "cs-links-"));
  bigTranscript(dir, S1, 0.05);
  const scanner = new LinkScanner();
  assert.equal((await scanner.scan([dir])).get(S1)?.forkParent, "parent-1");
  assert.equal(scanner.bytesRead, fs.statSync(nodePath.join(dir, `${S1}.jsonl`)).size);
});

test("only files named by a session id are transcripts; Claude Code's orphaned copies are not", async () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "cs-links-"));
  bigTranscript(dir, S1, 0.01);
  bigTranscript(dir, `${S1}.orphaned-1700000000000-0badc0de`, 0.01);
  assert.deepEqual([...(await new LinkScanner().scan([dir])).keys()], [S1]);
});
