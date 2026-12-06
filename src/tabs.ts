import * as vscode from "vscode";
import * as fs from "node:fs";

/**
 * The terminals this extension opened, by what they show: a conversation id, or a key
 * such as `tmux:<socket>:<session>` / `zellij:<name>` for a whole tmux/zellij session.
 * Terminals open as editor tabs, or in the bottom panel when `claudeSessions.openIn` is `panel`.
 */
export class TabManager {
  private byKey = new Map<string, vscode.Terminal>();
  /** Terminals this extension created, as opposed to ones it only adopted. */
  private own = new WeakSet<vscode.Terminal>();

  /**
   * `state` keeps which shell (by process id) shows which key, so the tabs VS Code brings back
   * after a window reload are recognised instead of opened a second time.
   */
  constructor(private state?: vscode.Memento) {}

  private async save(): Promise<void> {
    if (!this.state) return;
    const saved: Array<{ key: string; pid: number }> = [];
    for (const [key, t] of this.byKey) {
      const pid = this.own.has(t) ? await withTimeout(t.processId, 1000) : undefined;
      if (pid) saved.push({ key, pid });
    }
    await this.state.update(SAVED, saved);
  }

  /** Recognises a terminal VS Code brought back after a reload as one of this extension's tabs. */
  async revive(terminal: vscode.Terminal): Promise<void> {
    const saved = this.state?.get<Array<{ key: string; pid: number }>>(SAVED) ?? [];
    if (!saved.length || this.keyOf(terminal) !== undefined) return;
    const pid = await withTimeout(terminal.processId, 3000);
    const hit = pid && saved.find((s) => s.pid === pid);
    if (hit && !this.get(hit.key)) {
      this.byKey.set(hit.key, terminal);
      this.own.add(terminal);
    }
  }

  isOwn(terminal: vscode.Terminal): boolean {
    return this.own.has(terminal);
  }

  /** Whether the command started in the terminal still runs (its shell has a child process). */
  async isRunning(terminal: vscode.Terminal): Promise<boolean> {
    const pid = await withTimeout(terminal.processId, 1000);
    return !!pid && hasChildren(pid);
  }

  /** Waits until the terminal's shell is back at its prompt; false if it isn't within `ms`. */
  async waitIdle(terminal: vscode.Terminal, ms: number): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      if (!(await this.isRunning(terminal))) return true;
    }
    return false;
  }

  /** The open terminal for a key, if it is still running. */
  get(key: string): vscode.Terminal | undefined {
    const t = this.byKey.get(key);
    if (t && t.exitStatus === undefined) return t;
    if (t) this.byKey.delete(key);
    return undefined;
  }

  keyOf(terminal: vscode.Terminal): string | undefined {
    for (const [k, t] of this.byKey) if (t === terminal) return k;
    return undefined;
  }

  /** Remembers a terminal the extension did not create (e.g. one moved into the editor area). */
  adopt(key: string, terminal: vscode.Terminal): void {
    this.byKey.set(key, terminal);
  }

  forget(terminal: vscode.Terminal): void {
    for (const [k, t] of this.byKey) if (t === terminal) this.byKey.delete(k);
    void this.save();
  }

  /** Brings an open terminal forward; false if there is none for the key. */
  focus(key: string): boolean {
    const t = this.get(key);
    t?.show(false);
    return !!t;
  }

  /** Opens a new terminal for the key and runs a command line in it. */
  open(key: string, name: string, cwd: string | undefined, command: string, where: "editor" | "panel" = openIn()): vscode.Terminal {
    const terminal = vscode.window.createTerminal({
      name: name || "Claude",
      cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
      iconPath: new vscode.ThemeIcon("comment-discussion"),
      location: where === "editor" ? { viewColumn: vscode.ViewColumn.Active, preserveFocus: false } : vscode.TerminalLocation.Panel,
    });
    this.byKey.set(key, terminal);
    this.own.add(terminal);
    terminal.show(false);
    terminal.sendText(command, true);
    void this.save();
    return terminal;
  }

  /** Closes the tab for a key if this extension opened it; a terminal it only adopted is left open. */
  close(key: string): void {
    const t = this.byKey.get(key);
    if (!t) return;
    this.byKey.delete(key);
    if (this.own.has(t)) t.dispose();
    void this.save();
  }

  /** Renames the tab for a key, if it is open. */
  async rename(key: string, name: string): Promise<void> {
    const t = this.get(key);
    if (!t) return;
    t.show(false);
    await vscode.commands.executeCommand("workbench.action.terminal.renameWithArg", { name });
  }
}

export function openIn(): "editor" | "panel" {
  return vscode.workspace.getConfiguration("claudeSessions").get<"editor" | "panel">("openIn", "editor");
}

const SAVED = "claudeSessions.tabs";

/** A promise's value, or undefined if it takes longer than `ms`. */
export function withTimeout<T>(p: Thenable<T>, ms: number): Promise<T | undefined> {
  return Promise.race([Promise.resolve(p), new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

function hasChildren(pid: number): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().length > 0;
  } catch {
    return false;
  }
}
