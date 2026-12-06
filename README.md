# Session Tree for Claude Code

A VS Code sidebar that shows your Claude Code conversations as **families**: each master
conversation with the conversations forked from it nested underneath, the sub-agents
Claude started inside each one, and where each one is running. Open, preview, fork,
rename, stop and delete them from the sidebar.

> Unofficial community extension, not affiliated with or endorsed by Anthropic.
> Claude and Claude Code are trademarks of Anthropic.

```
CONVERSATIONS · 3 open                         [🔍] [+] [tmux] [⟳]
▾ 📁 ~ (home folder)                          1 open
  ▾ ● dotfiles-cleanup                        working · VS Code terminal · 1 fork · 1 sub-agent running
      ● try-zsh-plugins                       waiting for you · background
    ▸ 🤖 Sub-agents                            1 running · 4 done
▾ 📁 webapp   ~/code · 2 open
  ▾ ● checkout-refactor                       waiting for you · background · 2 forks
      ● try-new-sdk                           working · tmux dev · window 1
      ⟲ keep-old-api                          closed
    ▾ 🤖 Sub-agents                            12 done · 1 stopped
        ✓ Map the payment flow                Explore · done
        ✓ Write the migration plan            Plan · done
        ▸ Earlier                             4 older
```

## Requirements

- **Linux, or Windows with WSL.** The extension reads process information from `/proc`.
  On Windows, open your folder in WSL (the *WSL* extension: `code .` from a WSL shell);
  the extension then runs on the Linux side. Remote-SSH to a Linux machine works the same
  way. macOS isn't supported.
- **Claude Code** installed, with `claude` on your `PATH` (or set
  `claudeSessions.claudeCommand`).
- VS Code 1.90 or newer.
- Optional: **tmux** or **zellij**, to group conversations by terminal session and to start
  forks and resumes next to their family.

## Install

From a release:

1. Download `session-tree-<version>.vsix` from the
   [Releases page](https://github.com/FrancoCalle/session-tree/releases).
2. In VS Code (connected to WSL or your Linux machine, if you use one): Extensions view →
   `…` menu → **Install from VSIX…**, and pick the file. Or from a terminal:
   `code --install-extension session-tree-<version>.vsix`
3. The **Session Tree** icon appears in the activity bar.

From source:

```
git clone https://github.com/FrancoCalle/session-tree.git
cd session-tree
npm ci
npm run package
code --install-extension session-tree-*.vsix
```

## Privacy and what it touches

- **No network access and no telemetry.** Nothing leaves your machine.
- It reads Claude Code's own records under `~/.claude` (running sessions, transcripts,
  sub-agent logs), process information in `/proc`, and tmux / zellij session lists.
- It changes things only when you ask: starting, forking, resuming or renaming a
  conversation (by running `claude` or typing `/rename` into its terminal), stopping one
  (`claude stop`, or a terminate signal), and deleting one, which moves its files from
  `~/.claude` to `~/.local/share/session-tree/trash/` so it can be restored.

**Ctrl+Alt+A** (or 🔍) opens **Switch Conversation**: every conversation in one searchable
list, like Claude Code's agents view.

## How Claude Code links conversations

The sidebar follows what Claude Code itself records in `~/.claude`.

| Term | What it is | Where Claude Code records it |
|---|---|---|
| **Session id** | One stretch of a conversation, with one transcript file | `~/.claude/projects/<folder>/<id>.jsonl` |
| **Conversation** | The session ids that are really one conversation. Moving a conversation to the background gives it a **new id**; the old one gets a `continued-in` line pointing at the new one. | `continued-in` line in the old transcript |
| **Fork** | A *new* conversation that starts as a copy of another and then goes its own way | First `derived-from` line of the fork's transcript (`"via": "fork"`) |
| **Master** | A conversation not forked from anything | — |
| **Family** | A master and all its forks, forks of forks included | — |
| **Sub-agent** | A worker Claude starts *inside* a conversation (the Agent tool: Explore, Plan, your own agents…) to do part of a task. It reports back to that conversation and ends; it can't be resumed, forked or talked to from outside. | `~/.claude/projects/<folder>/<id>/subagents/agent-*.jsonl` and `.meta.json` |

How each is made: `/branch` forks the conversation and switches your terminal to the
fork (the original stays resumable); `/fork` copies it into a new background conversation
and you keep working where you are; the sidebar's ⑂ does the same in a new tab. Claude
starts sub-agents on its own; `/tasks` inside a conversation lists the ones still working.
A sub-agent of the type `fork` (a **fork worker**) starts with a copy of the
conversation, but it is still a sub-agent: it reports back and ends.

Things that are **not** lineage:

- **The folder.** A conversation's transcript lives in the folder it was started from,
  and forks inherit it, so a family always sits in one folder. But two conversations in
  the same folder are unrelated unless one was forked from the other.
- **tmux / zellij.** These only say *where a conversation is running right now*. A fork
  can run in a different tmux window, in the background, or in a VS Code terminal and is
  still a fork of the same master.
- **Claude's background list.** After you move a conversation to the background, its
  terminal (e.g. a tmux pane) is left showing Claude Code's list of *all* background
  conversations on the machine, from every folder. A conversation appearing in that list
  says nothing about how it relates to the pane it's listed in.
- **Spare processes.** Claude Code keeps idle background processes ready to take the
  next background job. They have no conversation and are not listed.
- **Claude Code's agents view** (press ← twice on an empty prompt, or run
  `claude agents`). The first ← could move the cursor, so Claude asks for a second; that
  one moves the conversation to the background and opens the view. It lists every session
  on the machine, from every folder, without saying how they relate. It is not a list of
  the current conversation's branches. The sidebar lists the same sessions, grouped by
  family; Switch Conversation gives the same quick list.

## What the sidebar shows

1. **Group**: by project folder (default), or, with the title-bar switch, by the tmux /
   zellij session the master runs in. A master moved to the background stays with the
   tmux session it was moved from.
2. **Master conversations** in that group.
3. **Forks**, nested under the conversation they were forked from, as deep as they go.
   Every conversation is listed exactly once, under its parent. Where it runs is a label,
   not a separate list.
4. **Sub-agents**, in one collapsed row at the end of each conversation that has any,
   kept apart from forks. Running ones first, then the 10 most recent; older ones under
   *Earlier*. A conversation's label says how many sub-agents are running right now.

A family is listed while anything in it is open, and then all its forks are shown,
closed ones included (⟲, resumable).

Each conversation's label says its status and where it runs; hover for the folder, the
current session id, what it was forked from, and any earlier ids it had before moving.

## Opening a conversation

**Click an open conversation to open it in its own editor tab**, like opening a file.
Clicking it again brings the same tab forward. Closing the tab closes only the view: the
conversation keeps running where it lives (except ⚠ below).

**Click a closed conversation (⟲) to preview it**: a read-only tab with each of your
prompts, Claude's steps one line each, and its replies (the last 30 turns; for a very long
transcript, its most recent part). Nothing starts. ▶ on the row, or in the preview tab's
title bar, resumes it. Right-click → **Preview Transcript** peeks at an open conversation
the same way, without attaching to it; the preview updates as the conversation goes on.

| Where it runs | What the tab shows |
|---|---|
| Background | `claude attach <job>` |
| tmux pane | A small *view* tmux session grouped with the conversation's tmux session (`claude-view-<id>`), pointed at the conversation's window and pane. Your own tmux client stays on whatever window it was showing. The view removes itself when its tab closes. |
| zellij | `zellij attach <session>`, one tab per zellij session (pane focus not available) |
| A terminal in this window's bottom panel | That terminal, moved up into an editor tab |
| A terminal outside this window | Can't be shown; you're offered "Fork Into a Tab" or "Copy Resume Command" |
| Closed (▶) | Resumed in its family's tmux / zellij session if it has one, else directly in a tab ⚠ |

⚠ A conversation started or resumed directly in a tab (no tmux / zellij in the family)
lives in that tab: closing the tab ends it, as closing a terminal does.

Set `claudeSessions.openIn` to `panel` to open in the bottom terminal panel instead, or
right-click → **Open in Terminal Panel** for a single conversation.

## Sub-agents

Click a sub-agent to read what it did in a read-only tab, like a single click on a file:
the next sub-agent you click replaces it, unless you double-click the tab to keep it. The
tab shows the task the sub-agent was given, one line per step
(✗ marks a failed tool call), and the report it handed back. The tab updates while the
sub-agent works.

| Icon | Status | Meaning |
|---|---|---|
| spinner | running | its conversation is open and it wrote in the last 10 minutes |
| ⌚ | running, no recent activity | its conversation is open, it hasn't finished, and it has been quiet for 10+ minutes (often a long command) |
| ✓ | done | it handed back its report, or ended its turn |
| ■ | stopped | you stopped it |
| ⊘ | didn't finish | its conversation closed, or restarted, before it finished |

## Switch Conversation (Ctrl+Alt+A)

Every conversation in the sidebar in one list, under the same group headings, forks
labelled "fork of …". Type to filter by name, fork, status or where it runs; Enter opens it
in its tab, exactly as clicking it in the sidebar does (a background conversation opens
with `claude attach`, as in Claude's agents view). Also in the sidebar's title bar (🔍)
and the Command Palette. Rebind it under *Keyboard Shortcuts* → `claudeSessions.switch`.

## Stopping and deleting

Right-click a conversation, or select it and press a key. Select several with Ctrl/Shift
to act on all of them at once.

| Action | What happens |
|---|---|
| **Stop** | Ends the conversation's Claude process; the conversation is kept and can be resumed. A background one is stopped with `claude stop`; any other gets SIGTERM, on which Claude saves and exits and its terminal returns to the shell prompt. Asks first if it is working. If it hasn't stopped after 10 s you're offered a force stop. |
| **Delete…** (Delete key) | Deletes the conversation **and its forks**, after a confirmation that lists them. Running ones are stopped first. A background one is also taken off Claude Code's background list with `claude rm` (which refuses, and so stops the delete, if its worktree has unsaved work). |
| **Delete Closed Forks…** | Deletes every closed fork under the conversation that has nothing open beneath it. The quick clean-up after trying things out. |

Claude Code has no command to delete a single conversation, so the plugin moves the
session's own files (its transcript, its folder with sub-agents and tool output, and its
`file-history`, `session-env` and `tasks` folders under `~/.claude`) into its trash at
`~/.local/share/session-tree/trash/`, with a record of where each came from.

- **Undo**: the notification after a delete has an Undo button.
- **Later**: `…` menu in the sidebar's title bar → **Restore Deleted Conversation**.
  It never overwrites a file that has reappeared at its old place.
- **For good**: `…` → **Empty Trash…**.

## Buttons (on hover), right-click and keys

| On | Buttons | Right-click also has |
|---|---|---|
| Folder / tmux / zellij group | **+** new conversation here · terminal: open the tmux/zellij session in a tab | |
| Open conversation | open in tab · ⑂ fork · ✎ rename (not for background ones) | Open in Terminal Panel · Preview Transcript · Copy Session ID · Copy Resume Command · Stop · Delete… |
| Closed conversation | ▶ resume in tab · ⑂ fork | Open in Terminal Panel · Preview Transcript · Copy Session ID · Copy Resume Command · Delete… |
| Conversation with closed forks | | Delete Closed Forks… |
| Sub-agent | click: read what it did | |

Keys in the sidebar: **Enter** opens (or previews a closed one), **F2** renames,
**Delete** deletes. **Ctrl+Alt+A** opens Switch Conversation.

Ctrl+Alt+A doesn't reach VS Code while a terminal has focus, and conversations are
terminal tabs: VS Code sends the keys to the terminal unless a command is listed in
`terminal.integrated.commandsToSkipShell`. To make it work inside conversation tabs too, add
this to your settings.json:

```json
"terminal.integrated.commandsToSkipShell": ["claudeSessions.switch"]
```

- **Fork**, **new** and **resume** start next to the family: a new window in the tmux
  session the conversation (or its family) uses (created in the background, so your
  tmux client doesn't jump), a new zellij pane, or directly in a tab. Then they open in a
  tab. A fork starts from the conversation's newest id that has a transcript.
- **Rename** types `/rename <name>` into the conversation's tmux pane, zellij pane (when
  zellij supports `write-chars --pane-id`) or VS Code terminal, and renames its tab. It
  isn't offered for conversations it can't type into (background, other terminals).
- **Resume** checks first that the conversation isn't already starting or running, so a
  second click brings its tab forward instead of starting a second Claude.
- Tabs survive **Reload Window**: VS Code brings them back and the sidebar still knows
  them. A tab whose attach has ended (you detached, or it exited) attaches again when you
  click the conversation.

## Limits

- A conversation that has had no messages yet can't be forked: Claude Code writes the
  transcript only after the first message.
- Rename only works while the conversation is waiting for input; text already typed at
  its prompt would end up in front of the command.
- **zellij support is untested** (zellij wasn't installed where this was built); it
  follows zellij's documented CLI. Go to opens the zellij session but not the pane.
- A conversation in "Other terminals" (another VS Code window, Windows Terminal) can't be
  focused; fork it here or copy its resume command.
- Linux/WSL only (uses `/proc`). Reads `~/.claude`; writes there only when you delete a
  conversation (moving its files to the trash) or restore one.
- Something not working? **Output** panel → **Session Tree** has the log.

## Development

```
npm ci
npm test          # compiles, then runs the unit tests (node:test)
npm run package   # builds session-tree-<version>.vsix
npm run e2e       # installs that .vsix into a clean VS Code and tries it (see e2e/run.js)
```

The end-to-end test downloads a clean VS Code (`-- --vscode 1.90.0` for a given version),
installs the package into an empty profile, and runs it against a made-up home folder:
the sidebar, previews, delete and restore, stop. It needs a display; on a machine without
one, run it under `xvfb-run -a`. CI runs it on the oldest supported VS Code and the latest.

`src/` holds the extension; the parts that don't need VS Code (how conversations,
forks and sub-agents are linked, transcript rendering, tmux/zellij parsing, the trash)
are plain modules with tests in `test/`. Issues and pull requests are welcome; please
run `npm test` first, and never include real transcripts or session ids in tests.

## Settings

- `claudeSessions.openIn`: `editor` (default, one tab per conversation) or `panel`.
- `claudeSessions.groupBy`: `folder` (default) or `terminal`.
- `claudeSessions.scope`: `all` (default) or `workspace` (only this window's folders).
- `claudeSessions.showHelperSessions`: also list sessions started by tools and SDKs.
- `claudeSessions.showSubagents`: list each conversation's sub-agents (default on).
- `claudeSessions.claudeCommand`: command used to start Claude Code (default `claude`).

## License

[MIT](LICENSE)
