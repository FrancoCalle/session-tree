import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Place } from "./groups";
import {
  parseEnviron,
  parseTmuxClients,
  parseTmuxPanes,
  parseTmuxSessions,
  parseZellijSessions,
  supportsPaneId,
  zellijClientSession,
  TmuxClient,
  TmuxPane,
  TmuxSession,
  TMUX_CLIENTS_FORMAT,
  TMUX_PANES_FORMAT,
  TMUX_SESSIONS_FORMAT,
} from "./places";
import { findOwner, readPpid } from "./procTree";
import { isViewSession } from "./shell";

/** Runs a program without a shell. Resolves stdout, or undefined if it failed or is missing. */
export function run(file: string, args: string[], timeoutMs = 3000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout) => resolve(err ? undefined : stdout));
  });
}

/** Like run, but reports the error text so the user can be told what went wrong. */
export function runOrError(file: string, args: string[], timeoutMs = 5000): Promise<{ out?: string; error?: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs }, (err, stdout, stderr) =>
      resolve(err ? { error: (stderr || err.message).trim() } : { out: stdout }),
    );
  });
}

export function defaultTmuxSocket(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${uid}`, "default");
}

export const tmuxPlaceKey = (socket: string, sessionId: string) => `tmux:${socket}:${sessionId}`;
export const zellijPlaceKey = (name: string) => `zellij:${name}`;

/** Where one Claude process runs. */
export interface Location {
  placeKey: string;
  tmux?: { socket: string; pane: TmuxPane; session: TmuxSession };
  zellij?: { session: string; pane?: string };
}

export interface TmuxServer {
  socket: string;
  sessions: TmuxSession[];
  panes: Map<string, TmuxPane>;
  clients: TmuxClient[];
}

export interface PlaceInfo extends Place {
  tmux?: { socket: string; session: TmuxSession };
  zellij?: { name: string };
}

export interface Snapshot {
  places: PlaceInfo[];
  locations: Map<number, Location>;
  tmuxServers: Map<string, TmuxServer>;
  zellijAvailable: boolean;
}

function readEnviron(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "latin1");
  } catch {
    return "";
  }
}

let zellijPresent: boolean | undefined;
let zellijCheckedAt = 0;
async function zellijAvailable(): Promise<boolean> {
  if (zellijPresent === undefined || Date.now() - zellijCheckedAt > 60_000) {
    zellijPresent = (await run("zellij", ["--version"])) !== undefined;
    zellijCheckedAt = Date.now();
  }
  return zellijPresent;
}

let paneIdSupport: boolean | undefined;
export async function zellijCanTypeIntoPane(): Promise<boolean> {
  if (paneIdSupport === undefined) {
    paneIdSupport = supportsPaneId((await run("zellij", ["action", "write-chars", "--help"])) ?? "");
  }
  return paneIdSupport;
}

async function readTmuxServer(socket: string): Promise<TmuxServer | undefined> {
  const sessionsOut = await run("tmux", ["-S", socket, "list-sessions", "-F", TMUX_SESSIONS_FORMAT]);
  if (sessionsOut === undefined) return undefined;
  const [panesOut, clientsOut] = await Promise.all([
    run("tmux", ["-S", socket, "list-panes", "-a", "-F", TMUX_PANES_FORMAT]),
    run("tmux", ["-S", socket, "list-clients", "-F", TMUX_CLIENTS_FORMAT]),
  ]);
  const sessions = parseTmuxSessions(sessionsOut);
  const views = new Set(sessions.filter((s) => isViewSession(s.name)).map((s) => s.id));
  return {
    socket,
    // The plugin's own view sessions are not places of the user's.
    sessions: sessions.filter((s) => !views.has(s.id)),
    panes: parseTmuxPanes(panesOut ?? "", (id) => views.has(id)),
    clients: parseTmuxClients(clientsOut ?? ""),
  };
}

/**
 * Looks at every running Claude process and every tmux / zellij session, and works out
 * which place each process belongs to.
 */
export async function snapshot(
  processes: Array<{ pid: number; kind?: string }>,
  vscodeTerminalPids: Set<number>,
): Promise<Snapshot> {
  const env = new Map(processes.map((p) => [p.pid, parseEnviron(readEnviron(p.pid))]));

  const sockets = new Set<string>();
  if (fs.existsSync(defaultTmuxSocket())) sockets.add(defaultTmuxSocket());
  for (const e of env.values()) if (e.tmux) sockets.add(e.tmux.socket);

  const [servers, haveZellij] = await Promise.all([
    Promise.all([...sockets].map(readTmuxServer)),
    zellijAvailable(),
  ]);
  const tmuxServers = new Map<string, TmuxServer>();
  for (const s of servers) if (s) tmuxServers.set(s.socket, s);

  const places = new Map<string, PlaceInfo>();
  const defaultSocket = defaultTmuxSocket();
  for (const server of tmuxServers.values()) {
    for (const session of server.sessions) {
      const key = tmuxPlaceKey(server.socket, session.id);
      const name = server.socket === defaultSocket ? session.name : `${session.name} (${path.basename(server.socket)})`;
      places.set(key, { key, kind: "tmux", name, attached: session.attached, tmux: { socket: server.socket, session } });
    }
  }
  if (haveZellij) {
    for (const z of parseZellijSessions((await run("zellij", ["list-sessions", "--no-formatting"])) ?? "")) {
      const key = zellijPlaceKey(z.name);
      places.set(key, { key, kind: "zellij", name: z.name, attached: z.current || undefined, zellij: { name: z.name } });
    }
  }

  const locations = new Map<number, Location>();
  for (const p of processes) {
    const e = env.get(p.pid)!;
    if (e.tmux) {
      const server = tmuxServers.get(e.tmux.socket);
      const pane = server?.panes.get(e.tmux.pane);
      const session = pane && server?.sessions.find((s) => s.id === pane.sessionId);
      if (server && pane && session) {
        locations.set(p.pid, { placeKey: tmuxPlaceKey(server.socket, session.id), tmux: { socket: server.socket, pane, session } });
        continue;
      }
    }
    if (e.zellij) {
      const key = zellijPlaceKey(e.zellij.session);
      // zellij may not be on this PATH, or the list may lag; the process still says where it is.
      if (!places.has(key)) places.set(key, { key, kind: "zellij", name: e.zellij.session, zellij: { name: e.zellij.session } });
      locations.set(p.pid, { placeKey: key, zellij: e.zellij });
      continue;
    }
    if (p.kind === "bg") {
      locations.set(p.pid, { placeKey: "background" });
      continue;
    }
    if (findOwner(p.pid, vscodeTerminalPids, readPpid) !== undefined) {
      locations.set(p.pid, { placeKey: "vscode" });
      continue;
    }
    locations.set(p.pid, { placeKey: "other" });
  }

  places.set("vscode", { key: "vscode", kind: "vscode", name: "VS Code terminals" });
  places.set("other", { key: "other", kind: "other", name: "Other terminals" });
  places.set("background", { key: "background", kind: "background", name: "Background sessions" });

  return { places: [...places.values()], locations, tmuxServers, zellijAvailable: haveZellij };
}

/** VS Code terminals (by their shell's pid) showing a zellij session, from the clients' command lines. */
export function zellijClientsIn(terminalPids: Set<number>): Map<string, number> {
  const out = new Map<string, number>();
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return out;
  }
  for (const n of pids) {
    let argv: string[];
    try {
      if (fs.readFileSync(`/proc/${n}/comm`, "utf8").trim() !== "zellij") continue;
      argv = fs.readFileSync(`/proc/${n}/cmdline`, "utf8").split("\0").filter(Boolean);
    } catch {
      continue;
    }
    const session = zellijClientSession(argv);
    if (!session) continue;
    const owner = findOwner(Number(n), terminalPids, readPpid);
    if (owner !== undefined) out.set(session, owner);
  }
  return out;
}
