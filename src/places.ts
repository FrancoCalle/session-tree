/** Parsing for tmux and zellij: where a Claude process runs, and what sessions exist. */

export interface ProcessPlace {
  tmux?: { socket: string; pane: string };
  zellij?: { session: string; pane?: string };
}

/** Reads the NUL-separated text of /proc/<pid>/environ. */
export function parseEnviron(text: string): ProcessPlace {
  const vars = new Map<string, string>();
  for (const entry of text.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) vars.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  const out: ProcessPlace = {};
  const tmux = vars.get("TMUX");
  const pane = vars.get("TMUX_PANE");
  if (tmux && pane) {
    // TMUX is "<socket path>,<server pid>,<session index>"; the path itself may contain commas.
    const parts = tmux.split(",");
    const socket = parts.length >= 3 ? parts.slice(0, -2).join(",") : parts[0];
    if (socket) out.tmux = { socket, pane };
  }
  const zSession = vars.get("ZELLIJ_SESSION_NAME");
  if (zSession) out.zellij = { session: zSession, pane: vars.get("ZELLIJ_PANE_ID") || undefined };
  return out;
}

// Free text (names) goes last on each line, so a tab inside a name cannot shift the other fields.
export const TMUX_PANES_FORMAT = "#{session_id}\t#{window_index}\t#{pane_id}\t#{pane_pid}\t#{window_name}";
export const TMUX_SESSIONS_FORMAT = "#{session_id}\t#{session_attached}\t#{session_windows}\t#{session_path}\t#{session_name}";
export const TMUX_CLIENTS_FORMAT = "#{client_pid}\t#{client_tty}\t#{session_id}";

export interface TmuxPane {
  sessionId: string;
  windowIndex: string;
  paneId: string;
  panePid: number;
  windowName: string;
}

export interface TmuxSession {
  id: string;
  attached: boolean;
  windows: number;
  path: string;
  name: string;
}

export interface TmuxClient {
  pid: number;
  tty: string;
  sessionId: string;
}

const lines = (out: string) => out.split("\n").filter((l) => l.length > 0);

/**
 * Panes by id. A window shared by grouped sessions is listed once per session; `isView` marks the
 * plugin's own view sessions, which never win over the user's session for a pane.
 */
export function parseTmuxPanes(out: string, isView: (sessionId: string) => boolean = () => false): Map<string, TmuxPane> {
  const panes = new Map<string, TmuxPane>();
  for (const line of lines(out)) {
    const f = line.split("\t");
    if (f.length < 5 || !f[0].startsWith("$") || !f[2].startsWith("%")) continue;
    const pane: TmuxPane = {
      sessionId: f[0],
      windowIndex: f[1],
      paneId: f[2],
      panePid: Number(f[3]),
      windowName: f.slice(4).join("\t"),
    };
    const seen = panes.get(pane.paneId);
    if (!seen || (isView(seen.sessionId) && !isView(pane.sessionId))) panes.set(pane.paneId, pane);
  }
  return panes;
}

/** The first tmux or zellij place in the list: where new work next to a conversation should go. */
export function firstMuxPlace<P extends { kind: string }>(places: Array<P | undefined>): P | undefined {
  return places.find((p): p is P => !!p && (p.kind === "tmux" || p.kind === "zellij"));
}

export function parseTmuxSessions(out: string): TmuxSession[] {
  const sessions: TmuxSession[] = [];
  for (const line of lines(out)) {
    const f = line.split("\t");
    if (f.length < 5 || !f[0].startsWith("$")) continue;
    sessions.push({ id: f[0], attached: Number(f[1]) > 0, windows: Number(f[2]), path: f[3], name: f.slice(4).join("\t") });
  }
  return sessions;
}

export function parseTmuxClients(out: string): TmuxClient[] {
  const clients: TmuxClient[] = [];
  for (const line of lines(out)) {
    const f = line.split("\t");
    if (f.length < 3 || !f[2].startsWith("$") || !Number.isInteger(Number(f[0]))) continue;
    clients.push({ pid: Number(f[0]), tty: f[1], sessionId: f[2] });
  }
  return clients;
}

export interface ZellijSession {
  name: string;
  current: boolean;
}

/** Reads `zellij list-sessions --no-formatting`. Exited (resurrectable) sessions are left out. */
export function parseZellijSessions(out: string): ZellijSession[] {
  const sessions: ZellijSession[] = [];
  for (const line of lines(out)) {
    if (/^No active zellij sessions/i.test(line)) continue;
    if (/\(EXITED/.test(line)) continue;
    const name = line.trim().split(/\s+/)[0];
    if (!name) continue;
    sessions.push({ name, current: /\(current\)/.test(line) });
  }
  return sessions;
}

/** True when this zellij can type into a chosen pane (`write-chars --pane-id`), not just the focused one. */
export function supportsPaneId(writeCharsHelp: string): boolean {
  return /--pane-id/.test(writeCharsHelp);
}

/** The session a zellij client shows, from its command line: `zellij attach NAME`, `zellij -s NAME`. */
export function zellijClientSession(argv: string[]): string | undefined {
  if (!argv.length || !/(^|\/)zellij$/.test(argv[0])) return undefined;
  const args = argv.slice(1);
  if (args.includes("--server")) return undefined;
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "-s" || args[i] === "--session") && args[i + 1]) return args[i + 1];
    if (args[i] === "attach" || args[i] === "a") {
      return args.slice(i + 1).find((a) => !a.startsWith("-"));
    }
  }
  return undefined;
}
