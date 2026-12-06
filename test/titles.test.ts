import { test } from "node:test";
import assert from "node:assert/strict";
import { titleFromTranscript, displayName } from "../src/titles";

const lines = (...objs: object[]) => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";

test("a custom title wins over an AI title", () => {
  const text = lines(
    { type: "custom-title", customTitle: "mine", sessionId: "s" },
    { type: "ai-title", aiTitle: "generated", sessionId: "s" },
  );
  assert.equal(titleFromTranscript(text), "mine");
});

test("the most recent custom title is used", () => {
  const text = lines(
    { type: "custom-title", customTitle: "old", sessionId: "s" },
    { type: "custom-title", customTitle: "new", sessionId: "s" },
  );
  assert.equal(titleFromTranscript(text), "new");
});

test("falls back to the AI title", () => {
  assert.equal(titleFromTranscript(lines({ type: "ai-title", aiTitle: "generated", sessionId: "s" })), "generated");
});

test("ignores a cut-off first line in a tail read", () => {
  const text = 'tle","customTitle":"broken"}\n' + lines({ type: "ai-title", aiTitle: "ok", sessionId: "s" });
  assert.equal(titleFromTranscript(text), "ok");
});

test("no title lines gives undefined", () => {
  assert.equal(titleFromTranscript(lines({ type: "user", message: "hi" })), undefined);
});

test("a name the user set beats the transcript title", () => {
  assert.equal(displayName({ sessionId: "abcdefgh-1", name: "chosen", nameSource: "user" }, "from-transcript"), "chosen");
});

test("a folder-derived name loses to the transcript title", () => {
  assert.equal(displayName({ sessionId: "abcdefgh-1", name: "proj-2e", nameSource: "derived" }, "Fix the parser"), "Fix the parser");
});

test("a folder-derived name is used when there is no transcript title", () => {
  assert.equal(displayName({ sessionId: "abcdefgh-1", name: "proj-2e", nameSource: "derived" }, undefined), "proj-2e");
});

test("with nothing else, shows the start of the session id", () => {
  assert.equal(displayName({ sessionId: "abcdefgh-1234" }, undefined), "abcdefgh");
});

// ---------- reading titles without re-reading unchanged files ----------

import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { TitleReader } from "../src/titles";

test("a transcript's title is read again only when the file changes", async () => {
  const file = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), "cs-titles-")), "t.jsonl");
  fs.writeFileSync(file, '{"type":"ai-title","aiTitle":"first"}\n');
  const reader = new TitleReader();
  assert.equal(await reader.read(file), "first");
  assert.equal(await reader.read(file), "first");
  assert.equal(reader.reads, 1);
  fs.appendFileSync(file, '{"type":"custom-title","customTitle":"renamed"}\n');
  assert.equal(await reader.read(file), "renamed");
  assert.equal(reader.reads, 2);
});
