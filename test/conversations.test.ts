import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConversations, families, groupFamilies, Links, Proc, FamilyNode } from "../src/conversations";

const proc = (sessionId: string, over: Partial<Proc> = {}): Proc => ({
  sessionId,
  pid: Math.floor(Math.random() * 1e6),
  startedAt: 0,
  parked: false,
  placeKey: "vscode",
  ...over,
});

const links = (entries: Record<string, Links>) => new Map(Object.entries(entries));

/** Compact picture: master -> forks, with the conversation's session ids joined by "+". */
const shape = (nodes: FamilyNode[]): unknown =>
  nodes.map((n) => {
    const label = n.conv.members.join("+") + (n.conv.live ? "" : "(closed)");
    return n.forks.length ? { [label]: shape(n.forks) } : label;
  });

test("a conversation moved to a new id is one conversation, current at the newest id", () => {
  const c = buildConversations(links({ a: { continuedIn: "b" }, b: { continuedIn: "c" } }), [proc("c")]);
  const conv = c.conversations.get("a")!;
  assert.deepEqual(conv.members, ["a", "b", "c"]);
  assert.equal(conv.currentId, "c");
  assert.equal(c.memberOf.get("b"), "a");
  assert.equal(c.conversations.size, 1);
});

test("a fork that was then moved to the background stays one fork of the same parent", () => {
  // The real "testing fork": forked from the master, then sent to the background under a new id.
  const c = buildConversations(
    links({ master: {}, tf: { forkParent: "master", continuedIn: "tfbg" } }),
    [proc("master"), proc("tfbg", { kind: "bg", placeKey: "background" })],
  );
  assert.deepEqual(shape(families(c)), [{ master: ["tf+tfbg"] }]);
});

test("a continuation whose own record says it forked from its predecessor is not a fork", () => {
  // Moving to the background writes continued-in on the old id and "via fork" on the new one.
  const c = buildConversations(links({ old: { continuedIn: "new" }, new: { forkParent: "old" } }), [proc("new")]);
  assert.deepEqual(shape(families(c)), ["old+new"]);
});

test("forking from an older id of a moved conversation still nests under that conversation", () => {
  const c = buildConversations(
    links({ a: { continuedIn: "b" }, b: {}, f: { forkParent: "a" } }),
    [proc("b"), proc("f")],
  );
  assert.deepEqual(shape(families(c)), [{ "a+b": ["f"] }]);
});

test("the terminal left behind after moving to the background is parked, not where the conversation runs", () => {
  const c = buildConversations(
    links({ d: { continuedIn: "bg" } }),
    [proc("d", { parked: true, placeKey: "tmux:work" }), proc("bg", { kind: "bg", placeKey: "background" })],
  );
  const conv = c.conversations.get("d")!;
  assert.deepEqual(conv.running.map((p) => p.sessionId), ["bg"]);
  assert.deepEqual(conv.parked.map((p) => p.sessionId), ["d"]);
  assert.equal(conv.live, true);
});

test("a process on an old id counts as parked once a newer id is running", () => {
  const c = buildConversations(links({ d: { continuedIn: "bg" } }), [proc("d"), proc("bg")]);
  assert.deepEqual(c.conversations.get("d")!.parked.map((p) => p.sessionId), ["d"]);
});

test("a conversation with only a parked terminal is closed", () => {
  const c = buildConversations(links({ d: { continuedIn: "bg" } }), [proc("d", { parked: true })]);
  assert.equal(c.conversations.get("d")!.live, false);
});

test("a closed master is shown so that its open fork has a home", () => {
  const c = buildConversations(links({ m: {}, f: { forkParent: "m" } }), [proc("f")]);
  assert.deepEqual(shape(families(c)), [{ "m(closed)": ["f"] }]);
});

test("every fork in a family is shown when anything in it is open", () => {
  const c = buildConversations(
    links({ m: {}, f1: { forkParent: "m" }, f2: { forkParent: "m" }, g: { forkParent: "f1" } }),
    [proc("g")],
  );
  assert.deepEqual(shape(families(c)), [{ "m(closed)": [{ "f1(closed)": ["g"] }, "f2(closed)"] }]);
});

test("families with nothing open are left out", () => {
  const c = buildConversations(links({ m: {}, f: { forkParent: "m" }, solo: {} }), [proc("solo")]);
  assert.deepEqual(shape(families(c)), ["solo"]);
});

test("a fork whose parent left no record still gets a closed master", () => {
  const c = buildConversations(links({ f: { forkParent: "gone" } }), [proc("f")]);
  assert.deepEqual(shape(families(c)), [{ "gone(closed)": ["f"] }]);
});

test("open conversations come first, then the oldest", () => {
  const c = buildConversations(
    links({ m: { created: 1 }, a: { forkParent: "m", created: 30 }, b: { forkParent: "m", created: 20 }, z: { forkParent: "m", created: 5 } }),
    [proc("m"), proc("a"), proc("b")],
  );
  assert.deepEqual(shape(families(c)), [{ m: ["b", "a", "z(closed)"] }]);
});

test("a parent loop does not hang or lose conversations", () => {
  const c = buildConversations(links({ a: { forkParent: "b" }, b: { forkParent: "a" } }), [proc("a"), proc("b")]);
  const text = JSON.stringify(shape(families(c)));
  assert.ok(text.includes("a") && text.includes("b"));
});

test("a conversation open in two terminals is one conversation with two processes", () => {
  const c = buildConversations(links({ x: {} }), [proc("x", { startedAt: 1 }), proc("x", { startedAt: 2 })]);
  assert.equal(c.conversations.size, 1);
  assert.equal(c.conversations.get("x")!.running.length, 2);
  assert.equal(c.conversations.get("x")!.running[0].startedAt, 2);
});

test("families are grouped by a key, keeping their order", () => {
  const c = buildConversations(links({ a: { created: 1 }, b: { created: 2 }, c: { created: 3 } }), [proc("a"), proc("b"), proc("c")]);
  const g = groupFamilies(families(c), (n) => (n.conv.id === "b" ? "two" : "one"));
  assert.deepEqual(
    g.map((x) => [x.key, x.masters.map((m) => m.conv.id)]),
    [["one", ["a", "c"]], ["two", ["b"]]],
  );
});

// ---------- a parent that no longer exists ----------

import { closedForks, subtree } from "../src/conversations";

test("a fork whose parent no longer exists anywhere is listed on its own, marked as such", () => {
  // Claude Code deletes old transcripts; the plugin can delete them too.
  const c = buildConversations(links({ child: { forkParent: "gone" } }), [proc("child")], () => false);
  assert.deepEqual(shape(families(c)), ["child"]);
  assert.equal(c.conversations.get("child")!.parentMissing, true);
});

test("a parent whose transcript exists in a folder that wasn't scanned still holds its forks", () => {
  const c = buildConversations(links({ child: { forkParent: "elsewhere" } }), [proc("child")], (id) => id === "elsewhere");
  assert.deepEqual(shape(families(c)), [{ "elsewhere(closed)": ["child"] }]);
  assert.equal(c.conversations.get("child")!.parentMissing, undefined);
});

test("without a way to check, a parent named by a fork is assumed to exist", () => {
  const c = buildConversations(links({ child: { forkParent: "p" } }), [proc("child")]);
  assert.deepEqual(shape(families(c)), [{ "p(closed)": ["child"] }]);
});

// ---------- which conversations an action covers ----------

interface T {
  id: string;
  live: boolean;
  kids: T[];
}
const t = (id: string, live: boolean, ...kids: T[]): T => ({ id, live, kids });
const ids = (xs: T[]) => xs.map((x) => x.id);

test("deleting a conversation covers all its forks, forks of forks included", () => {
  const tree = t("m", true, t("a", false, t("a1", true)), t("b", false));
  assert.deepEqual(ids(subtree(tree, (x) => x.kids)), ["m", "a", "a1", "b"]);
});

test("cleaning up closed forks takes only forks with nothing open beneath them", () => {
  const tree = t("m", true, t("a", false, t("a1", true)), t("b", false, t("b1", false)), t("c", true, t("c1", false)));
  // a has an open fork, so it stays; b goes with b1; c is open, but its closed fork c1 goes.
  assert.deepEqual(ids(closedForks(tree, (x) => x.kids, (x) => x.live)), ["b", "c1"]);
});

test("the conversation itself is never part of its closed-fork cleanup", () => {
  assert.deepEqual(ids(closedForks(t("m", false, t("a", false)), (x) => x.kids, (x) => x.live)), ["a"]);
});

// ---------- forks made in the background, and parents further up ----------

test("a fork of a background fork is nested under that fork", () => {
  // m1 moved to the background as m2; f1 was forked (in the background) from m2; f2 was forked from f1.
  const c = buildConversations(
    links({
      m1: { continuedIn: "m2" },
      m2: { forkParent: "m1" },
      "f1": { forkParent: "m2", earlierForkParents: ["m1"] },
      "f2": { forkParent: "f1", earlierForkParents: ["m2", "m1"] },
    }),
    [proc("m2"), proc("f1"), proc("f2")],
    () => true,
  );
  assert.deepEqual(shape(families(c)), [{ "m1+m2": [{ "f1": ["f2"] }] }]);
});

test("when the conversation a fork came from is gone, it is nested under the next one up", () => {
  const c = buildConversations(
    links({ "f2": { forkParent: "f1", earlierForkParents: ["m2"] }, m2: {} }),
    [proc("f2")],
    (id) => id !== "f1",
  );
  assert.deepEqual(shape(families(c)), [{ "m2(closed)": ["f2"] }]);
  assert.equal(c.conversations.get("f2")!.parentMissing, undefined);
});

test("when every conversation a fork came from is gone, it is listed on its own", () => {
  const c = buildConversations(links({ "f2": { forkParent: "f1", earlierForkParents: ["m2"] } }), [proc("f2")], () => false);
  assert.deepEqual(shape(families(c)), ["f2"]);
  assert.equal(c.conversations.get("f2")!.parentMissing, true);
});
