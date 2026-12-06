import { test } from "node:test";
import assert from "node:assert/strict";
import { StartGuard } from "../src/guard";

test("a conversation being started can't be started again until it shows up or the wait is over", () => {
  const g = new StartGuard(20_000);
  assert.equal(g.begin("c1", 1_000), true);
  assert.equal(g.begin("c1", 5_000), false, "a second click while it starts");
  assert.equal(g.begin("c2", 5_000), true, "another conversation is not held up");
  assert.equal(g.begin("c1", 21_001), true, "after the wait it may be tried again");
});

test("once it is seen running, the hold is lifted", () => {
  const g = new StartGuard(20_000);
  g.begin("c1", 0);
  g.end("c1");
  assert.equal(g.begin("c1", 1), true);
});
