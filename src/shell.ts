export function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_\-./:=@]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/** Collapses line breaks so a name can never submit a second line to a terminal. */
export function cleanName(name: string): string {
  return name.replace(/[\r\n]+/g, " ").trim();
}

function nameArg(name: string): string {
  const n = cleanName(name);
  return n ? ` -n ${shellQuote(n)}` : "";
}

export function newCommand(claude: string, sessionId: string, name: string): string {
  return `${claude} --session-id ${shellQuote(sessionId)}${nameArg(name)}`;
}

export function forkCommand(claude: string, parentId: string, childId: string, name: string): string {
  return `${claude} --resume ${shellQuote(parentId)} --fork-session --session-id ${shellQuote(childId)}${nameArg(name)}`;
}

export function resumeCommand(claude: string, sessionId: string): string {
  return `${claude} --resume ${shellQuote(sessionId)}`;
}

/** Opens a background session in the terminal; Claude Code addresses those by the first block of the id. */
export function attachCommand(claude: string, sessionId: string): string {
  const program = claude.trim().split(/\s+/)[0] || "claude";
  return `${program} attach ${shellQuote(sessionId.split("-")[0])}`;
}

/** Text typed into a running session to rename it. */
export function renameText(name: string): string {
  return `/rename ${cleanName(name)}`;
}

/** What tmux prints for a new window or session: its first pane and window index. */
const NEW_PANE_FORMAT = "#{pane_id}\t#{window_index}";

export function parseNewPane(out: string): { paneId: string; windowIndex: string } | undefined {
  const [paneId, windowIndex] = out.trim().split("\t");
  return paneId?.startsWith("%") && windowIndex ? { paneId, windowIndex } : undefined;
}

/**
 * Name of the tmux session behind a conversation's editor tab. The view is grouped with the
 * conversation's tmux session (same windows), but has its own current window, so pointing it
 * at the conversation does not move anyone else's tmux client.
 */
const VIEW_PREFIX = "claude-view-";

export function viewSessionName(conversationId: string): string {
  return VIEW_PREFIX + conversationId.split("-")[0].replace(/[^A-Za-z0-9_]/g, "_");
}

/** One of the plugin's own view sessions, not a session of the user's. */
export function isViewSession(name: string): boolean {
  return name.startsWith(VIEW_PREFIX);
}

/** Argument lists for `tmux`, always against an explicit server socket. */
export const tmuxArgs = {
  newWindow: (socket: string, sessionId: string, cwd: string, name: string): string[] => {
    const args = ["-S", socket, "new-window", "-d", "-P", "-F", NEW_PANE_FORMAT, "-t", `${sessionId}:`, "-c", cwd];
    const n = cleanName(name);
    return n ? [...args, "-n", n] : args;
  },
  newSession: (socket: string, name: string, cwd: string): string[] => {
    const n = cleanName(name);
    return ["-S", socket, "new-session", "-d", "-P", "-F", NEW_PANE_FORMAT, ...(n ? ["-s", n] : []), "-c", cwd];
  },
  typeLiteral: (socket: string, pane: string, text: string): string[] => ["-S", socket, "send-keys", "-t", pane, "-l", "--", text],
  pressEnter: (socket: string, pane: string): string[] => ["-S", socket, "send-keys", "-t", pane, "Enter"],
  attachLine: (socket: string, sessionId: string): string => `tmux -S ${shellQuote(socket)} attach-session -t ${shellQuote(sessionId)}`,
  /**
   * Shell line for a view tab: create (or reattach) the view session, have it removed when the
   * tab's client goes away, and show the conversation's window and pane. destroy-unattached is
   * set in the same command because setting it on a session with no client destroys it at once.
   */
  viewLine: (socket: string, sessionId: string, view: string, windowIndex: string, pane: string): string =>
    `tmux -S ${shellQuote(socket)} new-session -A -t ${shellQuote(sessionId)} -s ${shellQuote(view)}` +
    ` \\; set-option destroy-unattached on` +
    ` \\; select-window -t ${shellQuote(`${view}:${windowIndex}`)}` +
    ` \\; select-pane -t ${shellQuote(pane)}`,
  focusView: (socket: string, view: string, windowIndex: string, pane: string): string[][] => [
    ["-S", socket, "select-window", "-t", `${view}:${windowIndex}`],
    ["-S", socket, "select-pane", "-t", pane],
  ],
};

/** Argument lists for `zellij`, always against a named session. */
export const zellijArgs = {
  /** A new pane running the command; a shell stays behind when it exits, as in a terminal. */
  run: (session: string, cwd: string, name: string, command: string): string[] => {
    const n = cleanName(name);
    return ["--session", session, "run", "--cwd", cwd, ...(n ? ["--name", n] : []), "--", "bash", "-lc", `${command}; exec bash -l`];
  },
  writeChars: (session: string, pane: string, text: string): string[] => [
    "--session", session, "action", "write-chars", "--pane-id", pane, text,
  ],
  attachLine: (session: string): string => `zellij attach ${shellQuote(session)}`,
};
