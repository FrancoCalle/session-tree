# Changelog

## 0.6.0

- First public release, as **Session Tree for Claude Code**.
- **Stop** a conversation (background ones through `claude stop`, others with a terminate
  signal; a force stop is offered if needed). It can be resumed afterwards.
- **Delete** a conversation and its forks, or **Delete Closed Forks** in one go. Files go
  to a trash folder: Undo, Restore Deleted Conversation, Empty Trash.
- Clicking a closed conversation opens a read-only **preview** of its transcript; ▶
  resumes it. **Preview Transcript** peeks at an open one.
- Multi-select; Delete and F2 keys in the sidebar; a log in the Output panel.
- Forks made in the background nest under the right parent; a fork whose parent was
  deleted goes under the nearest earlier conversation that still exists.
- A second resume click no longer starts a second Claude; tabs survive Reload Window and
  re-attach after a detach; the extension's own tmux view sessions are no longer listed.

## 0.5.0

- Sub-agents listed under each conversation, with a read-only view of what each did.
- **Switch Conversation** (Ctrl+Alt+A): every conversation in one searchable list.

## 0.4.0

- Conversations open in their own editor tab on click.

## 0.3.0 and earlier

- Conversations organised as families: masters with their forks nested; grouping by
  folder or by tmux / zellij session; rename, fork, new conversation.
