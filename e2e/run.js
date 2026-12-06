#!/usr/bin/env node
// End-to-end test of the packaged extension, as a new user would get it: a clean copy of
// VS Code, an empty profile with only the .vsix installed, and a made-up home folder.
//
//   npm run package && npm run e2e                  latest VS Code
//   npm run e2e -- --vscode 1.90.0                  a given version
//   npm run e2e -- --vsix path/to.vsix --keep       a given package; keep the work folder
//
// Set VSCODE_EXECUTABLE to use a VS Code you have already unpacked instead of downloading one.
// Linux only, like the extension; without a display, run it under `xvfb-run -a`.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { runTests, downloadAndUnzipVSCode } = require("@vscode/test-electron");
const { buildFixture } = require("./fixture");

function option(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function newestVsix(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".vsix"));
  files.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
  return files[0] && path.join(dir, files[0]);
}

async function main() {
  // Run from a VS Code terminal, these variables point at that VS Code (VSCODE_IPC_HOOK_CLI
  // makes its command line act on the running instance); the test must not touch it.
  const given = process.env.VSCODE_EXECUTABLE;
  for (const k of Object.keys(process.env)) if (/^(VSCODE_|ELECTRON_)/.test(k)) delete process.env[k];
  const repo = path.resolve(__dirname, "..");
  const vsix = option("vsix") ? path.resolve(option("vsix")) : newestVsix(repo);
  if (!vsix) throw new Error("No .vsix found: run `npm run package` first.");
  const exe = given || (await downloadAndUnzipVSCode(option("vscode") || "stable"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "session-tree-e2e-"));
  const fx = buildFixture(work);
  try {
    const extensionsDir = path.join(work, "extensions");
    const userDataDir = path.join(work, "user-data");
    fs.mkdirSync(path.join(userDataDir, "User"), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, "User", "settings.json"),
      JSON.stringify(
        {
          "claudeSessions.claudeCommand": fx.fakeClaude,
          "telemetry.telemetryLevel": "off",
          "update.mode": "none",
          "extensions.autoUpdate": false,
          "extensions.autoCheckUpdates": false,
          "extensions.ignoreRecommendations": true,
          "workbench.enableExperiments": false,
          "workbench.startupEditor": "none",
          "security.workspace.trust.enabled": false,
          "git.enabled": false,
        },
        null,
        2,
      ),
    );

    console.log(`Installing ${path.basename(vsix)} into a clean profile`);
    // VS Code's command line, started the way bin/code does on Linux. Not bin/code itself: under
    // WSL it hands over to the Windows VS Code, which installs into your real profile instead.
    const cliJs = path.join(path.dirname(exe), "resources", "app", "out", "cli.js");
    const installed = execFileSync(exe, [cliJs, "--extensions-dir", extensionsDir, "--user-data-dir", userDataDir, "--install-extension", vsix], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" },
      encoding: "utf8",
    });
    process.stdout.write(installed);
    if (!fs.readdirSync(extensionsDir).some((d) => d.startsWith("session-tree.session-tree-"))) {
      throw new Error(`The .vsix wasn't installed into the clean extensions folder ${extensionsDir}.`);
    }

    await runTests({
      vscodeExecutablePath: exe,
      extensionDevelopmentPath: path.join(__dirname, "host"),
      extensionTestsPath: path.join(__dirname, "suite.js"),
      launchArgs: [
        fx.cwd,
        "--extensions-dir",
        extensionsDir,
        "--user-data-dir",
        userDataDir,
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        "--no-sandbox",
        "--disable-gpu",
      ],
      extensionTestsEnv: {
        HOME: fx.home,
        XDG_DATA_HOME: path.join(fx.home, ".local", "share"),
        // Keep away from any real tmux server.
        TMUX_TMPDIR: work,
        SESSION_TREE_E2E: "1",
        SESSION_TREE_E2E_INFO: JSON.stringify({ ...fx, extensionsDir }),
      },
    });
  } finally {
    try {
      process.kill(fx.pid, "SIGKILL");
    } catch {
      // already stopped by the test
    }
    if (process.argv.includes("--keep")) console.log(`Work folder kept: ${work}`);
    else fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`End-to-end test failed: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
