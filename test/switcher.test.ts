import { test } from "node:test";
import assert from "node:assert/strict";
import { statusLabel, switcherItems } from "../src/switcher";

const conv = (id: string, extra: Partial<{ title: string; parentTitle: string; live: boolean; status: string; where: string }> = {}) => ({
  id,
  title: extra.title ?? id,
  parentTitle: extra.parentTitle,
  live: extra.live ?? true,
  status: extra.status ?? "idle",
  where: extra.where ?? "",
});

test("conversations are listed under a heading per sidebar group, in sidebar order", () => {
  const items = switcherItems([
    { label: "webapp", convs: [conv("a"), conv("b", { parentTitle: "a" })] },
    { label: "~ (home folder)", convs: [conv("c")] },
  ]);
  assert.deepEqual(
    items.map((i) => (i.kind === "separator" ? `-- ${i.label}` : i.id)),
    ["-- webapp", "a", "b", "-- ~ (home folder)", "c"],
  );
});

test("a fork says which conversation it was forked from", () => {
  const [, , fork] = switcherItems([{ label: "g", convs: [conv("a", { title: "api" }), conv("b", { title: "try caching", parentTitle: "api" })] }]);
  assert.equal(fork.kind === "conv" && fork.description, "fork of api");
  const [, master] = switcherItems([{ label: "g", convs: [conv("a")] }]);
  assert.equal(master.kind === "conv" && master.description, "");
});

test("the icon shows whether a conversation is waiting, working or closed", () => {
  const items = switcherItems([
    { label: "g", convs: [conv("w", { title: "waits", status: "idle" }), conv("k", { title: "works", status: "busy" }), conv("c", { title: "shut", live: false })] },
  ]);
  const labels = items.filter((i) => i.kind === "conv").map((i) => i.label);
  assert.deepEqual(labels, ["$(circle-filled) waits", "$(loading~spin) works", "$(history) shut"]);
});

test("the second line says its status and where it runs", () => {
  const items = switcherItems([{ label: "g", convs: [conv("a", { status: "idle", where: "background" }), conv("b", { live: false })] }]);
  const details = items.filter((i) => i.kind === "conv").map((i) => i.detail);
  assert.deepEqual(details, ["waiting for you · background", "closed · opening it resumes it"]);
});

test("groups with no conversations are left out", () => {
  const items = switcherItems([{ label: "empty tmux", convs: [] }, { label: "g", convs: [conv("a")] }]);
  assert.deepEqual(items.map((i) => i.kind === "separator" ? i.label : i.id), ["g", "a"]);
});

test("status words match what the sidebar says", () => {
  assert.equal(statusLabel("idle"), "waiting for you");
  assert.equal(statusLabel("busy"), "working");
  assert.equal(statusLabel("shell"), "running a command");
  assert.equal(statusLabel(undefined), "open");
});
