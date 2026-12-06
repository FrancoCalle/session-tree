// Runs inside a clean VS Code with the extension installed from its .vsix (see run.js), against
// the made-up home folder from fixture.js. Each step is what a new user would do.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const EXTENSION_ID = "session-tree.session-tree";
const info = JSON.parse(process.env.SESSION_TREE_E2E_INFO || "{}");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function eventually(what, check, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (e) {
      if (Date.now() > end) throw new Error(`${what}: ${e.message}`);
      await sleep(200);
    }
  }
}

const transcript = (key) => path.join(info.project, `${info.ids[key]}.jsonl`);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The text of the open document with this URI scheme. */
const docText = (scheme) => {
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === scheme);
  assert.ok(doc, `no ${scheme} document is open`);
  return doc.getText();
};

exports.run = async function run() {
  const errors = [];
  let passed = 0;
  const step = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (e) {
      console.log(`  ✗ ${name}\n      ${e.message.split("\n").join("\n      ")}`);
      throw e;
    }
  };

  console.log(`\nSession Tree end-to-end test on VS Code ${vscode.version}`);
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  let api;

  await step("it is installed from the .vsix into a clean profile, with nothing else", async () => {
    assert.ok(ext, `${EXTENSION_ID} is not installed`);
    assert.ok(ext.extensionPath.startsWith(info.extensionsDir), `loaded from ${ext.extensionPath}, not the clean extensions folder`);
    const others = vscode.extensions.all.filter((e) => !e.packageJSON.isBuiltin && e.id !== EXTENSION_ID && e.id !== "e2e.session-tree-e2e-host");
    assert.deepEqual(others.map((e) => e.id), []);
  });

  await step("it starts", async () => {
    api = await ext.activate();
    assert.ok(ext.isActive);
    assert.ok(api, "no test API: SESSION_TREE_E2E was not passed through");
    api.answer("showErrorMessage", (message) => errors.push(String(message)));
  });

  const manifest = ext.packageJSON.contributes;
  await step("every command it declares is registered", async () => {
    const registered = new Set(await vscode.commands.getCommands(true));
    assert.deepEqual(manifest.commands.map((c) => c.command).filter((c) => !registered.has(c)), []);
  });

  await step("every menu entry and key points at a declared command", async () => {
    const declared = new Set(manifest.commands.map((c) => c.command));
    const used = [...Object.values(manifest.menus).flat(), ...manifest.keybindings].map((m) => m.command);
    assert.deepEqual([...new Set(used.filter((c) => !declared.has(c)))], []);
  });

  const rows = async () => (await api.rows()).map((r) => ({ ...r, line: "  ".repeat(r.depth) + r.label }));
  const row = async (label) => {
    const r = (await rows()).find((x) => x.label === label);
    assert.ok(r, `"${label}" is not in the sidebar`);
    return r;
  };

  await step("the sidebar shows the conversation, its forks nested, and its sub-agent", async () => {
    await eventually("sidebar", async () => {
      await api.refresh();
      assert.deepEqual((await rows()).map((r) => r.line), [
        "webapp",
        "  checkout-refactor",
        "    try-new-sdk",
        "      try-new-sdk, deeper",
        "    keep-old-api",
        "    Sub-agents",
        "      Map the payment flow",
      ]);
    });
    assert.match((await row("checkout-refactor")).description, /2 forks/);
    assert.match((await row("try-new-sdk")).description, /closed/);
  });

  await step("clicking a closed fork previews its transcript", async () => {
    const r = await row("try-new-sdk");
    await vscode.commands.executeCommand("claudeSessions.preview", r.item);
    const text = await eventually("preview", () => docText("claude-conversation"));
    assert.match(text, /^# try-new-sdk/);
    assert.match(text, /> Try the new payments SDK\./);
    assert.match(text, /The new SDK works\./);
  });

  await step("clicking a sub-agent shows its task, steps and report", async () => {
    const r = await row("Map the payment flow");
    await vscode.commands.executeCommand("claudeSessions.openSubagent", r.item);
    const text = await eventually("sub-agent view", () => docText("claude-subagent"));
    assert.match(text, /## Task\n\n> Find where payments are handled\./);
    assert.match(text, /\*\*Grep\*\* — charge/);
    assert.match(text, /## Report\n\nPayments go through checkout\.ts\./);
  });

  // Confirmations are answered with their first button; notifications are dismissed unless set below.
  api.answer("showWarningMessage", (...args) => args.filter((a) => typeof a === "string")[1]);
  api.answer("showInformationMessage", () => undefined);
  api.answer("showQuickPick", async (items) => (await items)[0]);

  await step("deleting a background fork moves its files to the trash and runs `claude rm`", async () => {
    await vscode.commands.executeCommand("claudeSessions.delete", (await row("keep-old-api")).item);
    assert.equal(fs.existsSync(transcript("oldApi")), false, "its transcript is still there");
    assert.equal(fs.readdirSync(api.trashDir).length, 1);
    assert.match(fs.readFileSync(info.calls, "utf8"), new RegExp(`^rm ${info.job}$`, "m"));
    await api.refresh();
    assert.ok(!(await rows()).some((r) => r.label === "keep-old-api"), "it is still in the sidebar");
  });

  await step("Restore Deleted Conversation puts it back", async () => {
    await vscode.commands.executeCommand("claudeSessions.restore");
    assert.equal(fs.existsSync(transcript("oldApi")), true);
    assert.deepEqual(fs.readdirSync(api.trashDir), []);
    await eventually("restored row", async () => {
      await api.refresh();
      await row("keep-old-api");
    });
  });

  await step("deleting a fork takes its own forks too, and Undo brings them all back", async () => {
    api.answer("showInformationMessage", (...args) => (args.includes("Undo") ? "Undo" : undefined));
    await vscode.commands.executeCommand("claudeSessions.delete", (await row("try-new-sdk")).item);
    for (const key of ["sdk", "deeper"]) {
      assert.equal(fs.existsSync(transcript(key)), true, `${key} transcript not restored`);
      assert.equal(fs.existsSync(path.join(info.claude, "file-history", info.ids[key], "x")), true, `${key} file history not restored`);
    }
    assert.deepEqual(fs.readdirSync(api.trashDir), []);
    api.answer("showInformationMessage", () => undefined);
  });

  await step("Stop ends the running conversation's process", async () => {
    assert.ok(alive(info.pid), "the stand-in process isn't running");
    await vscode.commands.executeCommand("claudeSessions.stop", (await row("checkout-refactor")).item);
    await eventually("process end", () => assert.equal(alive(info.pid), false, "still running"), 12000);
  });

  await step("nothing reported an error", async () => {
    assert.deepEqual(errors, []);
  });

  console.log(`\n  ${passed} steps passed\n`);
};
