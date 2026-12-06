import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { SessionRecord, filterSessions, isSpare, pidAlive, readSessionRecords, sameProcess } from "./sessionStore";
import { displayName, TitleReader } from "./titles";
import { forkParentFromArgv, LinkScanner, projectSlug, readArgv } from "./lineage";
import { buildConversations, closedForks, Conversation, families, FamilyNode, flatten, groupFamilies, Links, Proc, subtree } from "./conversations";
import { findOwner, readPpid, readStartTime } from "./procTree";
import { attachCommand, cleanName, forkCommand, newCommand, parseNewPane, renameText, resumeCommand, shellQuote, tmuxArgs, viewSessionName, zellijArgs } from "./shell";
import { defaultTmuxSocket, Location, PlaceInfo, run, runOrError, snapshot, Snapshot, zellijCanTypeIntoPane, zellijClientsIn } from "./mux";
import { openIn, TabManager, withTimeout } from "./tabs";
import { StartGuard } from "./guard";
import { firstMuxPlace } from "./places";
import { arrange, countLabel, isActive, SubagentRecord, SubagentScanner, SubagentStatus, subagentStatus, typeLabel } from "./subagents";
import { renderSubagent } from "./subagentView";
import { renderConversation } from "./conversationView";
import { statusLabel, SwitchConv, switcherItems } from "./switcher";
import { JobInfo, jobsFor, listTrash, moveToTrash, restoreFromTrash, sessionPaths, stopActions } from "./remove";

const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const SESSIONS_DIR = path.join(CLAUDE_DIR, "sessions");
const PROJECTS_DIR = path.join(CLAUDE_DIR, "projects");
const JOBS_DIR = path.join(CLAUDE_DIR, "jobs");
const PENDING_KEY = "pendingForks";
const POLL_MS = 4000;
/** Finished sub-agents listed before the rest go under "Earlier". */
const RECENT_SUBAGENTS = 10;
const SUBAGENT_SCHEME = "claude-subagent";
/** Transcript titles, re-read only when a transcript changes. */
const titleReader = new TitleReader();
/** How long a resumed conversation is given to show up before ▶ may start it again. */
const RESUME_WAIT_MS = 20_000;
const CONVERSATION_SCHEME = "claude-conversation";
/** A conversation preview reads at most this much from the end of its transcript (they reach hundreds of MB). */
const PREVIEW_BYTES = 8 << 20;
/** Where deleted conversations go, outside ~/.claude, so a delete can be undone. */
const TRASH_DIR = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "session-tree", "trash");

/**
 * Every prompt (messages, confirmations, quick picks, input boxes) goes through `ui`, which is
 * just `vscode.window` unless the end-to-end test (e2e/) has replaced a prompt to answer it.
 */
const promptAnswers = new Map<string, (...args: unknown[]) => unknown>();
const ui: typeof vscode.window = new Proxy(vscode.window, {
  get: (w, k) => (typeof k === "string" && promptAnswers.get(k)) || Reflect.get(w, k),
});

/** The "Session Tree" output channel: failures are logged there. */
let log: vscode.LogOutputChannel | undefined;

type GroupKind = "folder" | PlaceInfo["kind"];

interface GroupItem {
  type: "group";
  id: string;
  kind: GroupKind;
  label: string;
  folder?: string;
  place?: PlaceInfo;
  children: ConvItem[];
}

interface ConvItem {
  type: "conv";
  id: string;
  conv: Conversation;
  title: string;
  cwd: string;
  /** Newest session id that has a transcript; what fork and resume start from. */
  sourceId: string;
  /** False until the conversation's first message is written: nothing to fork or resume yet. */
  hasTranscript: boolean;
  /** The newest transcript file, if any. */
  transcript?: string;
  /** The process the conversation runs in now, and where that is. */
  record?: SessionRecord;
  location?: Location;
  /** Terminals left showing Claude's background list after the conversation moved away. */
  parkedAt: Location[];
  parent: GroupItem | ConvItem;
  group: GroupItem;
  /** Forks: conversations started as a copy of this one. */
  children: ConvItem[];
  /** Workers Claude started inside this conversation; shown apart from forks, read-only. */
  subagents?: SubagentsItem;
}

/** The "Sub-agents" row under a conversation. */
interface SubagentsItem {
  type: "subagents";
  id: string;
  parent: ConvItem;
  children: SubagentItem[];
  earlier?: EarlierItem;
  summary: string;
  running: number;
}

/** Older finished sub-agents, kept out of the way. */
interface EarlierItem {
  type: "earlier";
  id: string;
  parent: SubagentsItem;
  children: SubagentItem[];
}

interface SubagentItem {
  type: "subagent";
  id: string;
  parent: SubagentsItem | EarlierItem;
  rec: SubagentRecord;
  status: SubagentStatus;
  conversationTitle: string;
}

type Item = GroupItem | ConvItem | SubagentsItem | EarlierItem | SubagentItem;

/** What keybindings pass to a command: act on the sidebar's selection. */
const SELECTION = "selection";
type CommandArg = Item | typeof SELECTION | undefined;

class SessionsProvider implements vscode.TreeDataProvider<Item> {
  private changed = new vscode.EventEmitter<Item | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  roots: GroupItem[] = [];
  private byConv = new Map<string, ConvItem>();
  private bySession = new Map<string, ConvItem>();
  snap: Snapshot | undefined;
  private signature = "";
  private scanner = new LinkScanner();
  private subScanner = new SubagentScanner();
  private byFile = new Map<string, SubagentItem>();
  private refreshing: Promise<void> | undefined;
  private again = false;
  constructor(
    private state: vscode.Memento,
    private tabs: TabManager,
  ) {}

  getTreeItem(item: Item): vscode.TreeItem {
    switch (item.type) {
      case "group":
        return this.groupTreeItem(item);
      case "conv":
        return this.convTreeItem(item);
      case "subagents":
        return subagentsTreeItem(item);
      case "earlier":
        return earlierTreeItem(item);
      case "subagent":
        return subagentTreeItem(item);
    }
  }

  private groupTreeItem(g: GroupItem): vscode.TreeItem {
    const t = new vscode.TreeItem(g.label, vscode.TreeItemCollapsibleState.Expanded);
    t.id = g.id;
    const open = g.children.reduce((n, c) => n + countOpen(c), 0);
    const masters = g.children.length;
    const bits: string[] = [];
    if (g.kind === "tmux" || g.kind === "zellij") bits.push(g.kind);
    if (g.kind === "folder" && g.folder && g.folder !== os.homedir()) bits.push(tildify(path.dirname(g.folder)));
    bits.push(masters === 0 ? "no conversations" : `${open} open`);
    if (g.kind === "tmux") bits.push(g.place?.attached ? "attached" : "detached");
    t.description = bits.join(" · ");
    t.iconPath = groupIcon(g.kind, masters > 0);
    t.contextValue = `group.${g.kind}`;
    const tip = new vscode.MarkdownString();
    tip.appendMarkdown(`**${escapeMd(g.label)}** — ${groupExplanation(g)}\n\n`);
    tip.appendMarkdown("Each top-level conversation here is a master; expand it to see the conversations forked from it.");
    t.tooltip = tip;
    return t;
  }

  private convTreeItem(c: ConvItem): vscode.TreeItem {
    const { conv } = c;
    const t = new vscode.TreeItem(
      c.title,
      c.children.length
        ? vscode.TreeItemCollapsibleState.Expanded
        : c.subagents
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None,
    );
    t.id = c.id;
    // A click on a closed conversation only previews it; resuming starts a process, so it takes ▶.
    t.command = conv.live
      ? { command: "claudeSessions.open", title: "Open in Tab", arguments: [c] }
      : { command: "claudeSessions.preview", title: "Preview", arguments: [c] };
    const isFork = c.parent.type === "conv";
    const status = conv.live ? c.record?.status ?? "open" : "closed";
    const bits: string[] = [];
    bits.push(conv.live ? statusLabel(status) : "closed");
    if (conv.live) {
      const where = whereLabel(c.location, c.group);
      if (where) bits.push(where);
      if (conv.running.length > 1) bits.push(`open in ${conv.running.length} terminals`);
    }
    if (c.children.length) bits.push(c.children.length === 1 ? "1 fork" : `${c.children.length} forks`);
    const working = c.subagents?.running ?? 0;
    if (working) bits.push(working === 1 ? "1 sub-agent running" : `${working} sub-agents running`);
    t.description = bits.join(" · ");
    t.iconPath = conv.live ? statusIcon(status) : new vscode.ThemeIcon("history", new vscode.ThemeColor("disabledForeground"));
    const inBackground = c.location?.placeKey === "background";
    // ":closedForks" offers "Delete Closed Forks…" in the right-click menu.
    const cleanup = closedForks(c, (x) => x.children, (x) => x.conv.live).length ? ":closedForks" : "";
    // Rename (conv.live exactly) needs a pane or terminal it can type into.
    const elsewhere = c.location?.placeKey === "other" || (!!c.location?.zellij && !c.location.zellij.pane);
    t.contextValue = (!conv.live ? "conv.closed" : inBackground ? "conv.live.background" : elsewhere ? "conv.live.elsewhere" : "conv.live") + cleanup;

    const tip = new vscode.MarkdownString();
    tip.appendMarkdown(`**${escapeMd(c.title)}** — ${isFork ? "fork" : "master conversation"}\n\n`);
    if (isFork) tip.appendMarkdown(`- Forked from: **${escapeMd((c.parent as ConvItem).title)}**\n`);
    if (conv.parentMissing) tip.appendMarkdown("- Forked from a conversation that has since been deleted\n");
    tip.appendMarkdown(`- Status: ${conv.live ? statusLabel(status) : "closed"}\n`);
    if (conv.live) tip.appendMarkdown(`- Runs in: ${whereLabel(c.location, undefined) || "a terminal"}\n`);
    for (const p of c.parkedAt) {
      tip.appendMarkdown(`- ${whereLabel(p, undefined)} still shows Claude's background list from before it moved\n`);
    }
    tip.appendMarkdown(`- Folder: \`${tildify(c.cwd)}\`\n- Session id: \`${c.sourceId}\`\n`);
    if (conv.members.length > 1) {
      tip.appendMarkdown(`- Earlier ids (same conversation, moved): ${conv.members.slice(0, -1).map((m) => `\`${m.slice(0, 8)}\``).join(", ")}\n`);
    }
    tip.appendMarkdown(!conv.live ? "\nClick to preview it; ▶ resumes it." : `\nClick to open it in a tab.${inBackground ? "" : " Hover for fork and rename."}`);
    tip.appendMarkdown(` Right-click to ${conv.live ? "stop or delete" : "delete"} it.`);
    t.tooltip = tip;
    return t;
  }

  getChildren(item?: Item): Item[] {
    if (!item) return this.roots;
    switch (item.type) {
      case "conv":
        return item.subagents ? [...item.children, item.subagents] : item.children;
      case "subagents":
        return item.earlier ? [...item.children, item.earlier] : item.children;
      case "subagent":
        return [];
      default:
        return item.children;
    }
  }

  getParent(item: Item): Item | undefined {
    return item.type === "group" ? undefined : item.parent;
  }

  /** The sub-agent row for a transcript file, as of the last refresh. */
  subagentByFile(file: string): SubagentItem | undefined {
    return this.byFile.get(file);
  }

  /** The conversation item a session id belongs to. */
  forSession(sessionId: string): ConvItem | undefined {
    return this.bySession.get(sessionId);
  }

  liveItems(): ConvItem[] {
    return [...this.byConv.values()].filter((c) => c.conv.live);
  }

  allItems(): ConvItem[] {
    return [...this.byConv.values()];
  }

  /** Runs one refresh at a time; a request during a refresh triggers one more afterwards. */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    this.refreshing = this.load()
      .catch((e) => log?.error("Refreshing the sidebar failed:", e))
      .finally(() => {
        this.refreshing = undefined;
        if (this.again) {
          this.again = false;
          void this.refresh();
        }
      });
    return this.refreshing;
  }

  private async load(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("claudeSessions");
    const records = filterSessions(await readSessionRecords(SESSIONS_DIR), {
      isAlive: (r) => sameProcess(r, pidAlive, readStartTime) && !isSpare(r, (j) => fs.existsSync(path.join(JOBS_DIR, j, "state.json"))),
      showHelpers: cfg.get<boolean>("showHelperSessions", false),
    });
    const snap = await snapshot(records, new Set((await terminalsByPid()).keys()));

    // Links between session ids, from transcripts, from our own forks that have not written yet,
    // and from running forks' command lines.
    const cwdOfDir = new Map<string, string>();
    for (const r of records) cwdOfDir.set(path.join(PROJECTS_DIR, projectSlug(r.cwd)), r.cwd);
    const links: Map<string, Links> = await this.scanner.scan([...cwdOfDir.keys()]);
    const addParent = (child: string, parent: string) => {
      const l = links.get(child) ?? {};
      if (!l.forkParent) links.set(child, { ...l, forkParent: parent });
    };
    const pending = this.state.get<Record<string, string>>(PENDING_KEY, {});
    let pendingChanged = false;
    const runningIds = new Set(records.map((r) => r.sessionId));
    for (const [child, parent] of Object.entries(pending)) {
      if (links.get(child)?.forkParent) {
        delete pending[child];
        pendingChanged = true;
      } else if (runningIds.has(child) || links.has(child)) {
        addParent(child, parent); // A fork that failed to start is not listed.
      }
    }
    if (pendingChanged) void this.state.update(PENDING_KEY, pending);
    for (const r of records) {
      const parent = forkParentFromArgv(readArgv(r.pid));
      if (parent && parent !== r.sessionId) addParent(r.sessionId, parent);
    }

    const recordByPid = new Map(records.map((r) => [r.pid, r]));
    const procs: Proc[] = records.map((r) => ({
      sessionId: r.sessionId,
      pid: r.pid,
      startedAt: r.startedAt,
      kind: r.kind,
      jobId: r.jobId,
      parked: !!r.parkedJobId,
      placeKey: snap.locations.get(r.pid)?.placeKey ?? "other",
    }));
    // A fork's parent may have been deleted (by Claude Code's cleanup, or here); look for it in every project folder.
    const allDirs = await projectDirs();
    const convs = buildConversations(links, procs, (id) => allDirs.some((d) => fs.existsSync(path.join(d, `${id}.jsonl`))));
    let fams = families(convs);

    // Folder, transcript and title for each conversation shown.
    const transcriptOf = (id: string): string | undefined => {
      for (const d of cwdOfDir.keys()) {
        const f = path.join(d, id + ".jsonl");
        if (fs.existsSync(f)) return f;
      }
      return undefined;
    };
    const info = new Map<string, { title: string; cwd: string; sourceId: string; hasTranscript: boolean; transcript?: string }>();
    const titleFiles: string[] = [];
    const describe = async (conv: Conversation, parentCwd: string | undefined) => {
      const rec = conv.running[0] && recordByPid.get(conv.running[0].pid);
      let sourceId = conv.currentId;
      let sourceFile: string | undefined;
      for (let i = conv.members.length - 1; i >= 0; i--) {
        const f = transcriptOf(conv.members[i]);
        if (f) {
          sourceId = conv.members[i];
          sourceFile = f;
          break;
        }
      }
      const anyRec = rec ?? records.find((r) => conv.members.includes(r.sessionId));
      const cwd = anyRec?.cwd ?? (sourceFile ? cwdOfDir.get(path.dirname(sourceFile)) : undefined) ?? parentCwd ?? os.homedir();
      let fileTitle: string | undefined;
      for (let i = conv.members.length - 1; i >= 0 && !fileTitle; i--) {
        const f = transcriptOf(conv.members[i]);
        if (f) {
          titleFiles.push(f);
          fileTitle = await titleReader.read(f);
        }
      }
      const title = anyRec ? displayName(anyRec, fileTitle) : fileTitle ?? conv.id.slice(0, 8);
      info.set(conv.id, { title, cwd, sourceId, hasTranscript: !!sourceFile, transcript: sourceFile });
    };
    const walk = async (n: FamilyNode, parentCwd?: string): Promise<void> => {
      await describe(n.conv, parentCwd);
      for (const f of n.forks) await walk(f, info.get(n.conv.id)!.cwd);
    };
    for (const f of fams) await walk(f);
    titleReader.keepOnly(titleFiles);

    // Optional: only this window's folders.
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    if (scope() === "workspace" && folders.length) {
      fams = fams.filter((f) => folders.some((d) => within(d, info.get(f.conv.id)!.cwd)));
    }

    const locationOf = (conv: Conversation): Location | undefined => {
      const p = conv.running[0];
      return p ? snap.locations.get(p.pid) : undefined;
    };
    const parkedOf = (conv: Conversation): Location[] =>
      conv.parked.map((p) => snap.locations.get(p.pid)).filter((l): l is Location => !!l && (!!l.tmux || !!l.zellij));

    // Group families.
    const groupBy = cfg.get<"folder" | "terminal">("groupBy", "folder");
    const groupKeyOf = (fam: FamilyNode): string => {
      if (groupBy === "folder") return `folder:${info.get(fam.conv.id)!.cwd}`;
      // Where the master runs; a master moved to the background stays with the terminal it left.
      for (const conv of flatten(fam)) {
        const loc = locationOf(conv);
        if (!loc) continue;
        if (loc.placeKey === "background") {
          const parked = parkedOf(conv)[0];
          if (parked) return parked.placeKey;
        }
        return loc.placeKey;
      }
      return "other";
    };
    const grouped = groupFamilies(fams, groupKeyOf);
    if (groupBy === "terminal") {
      // tmux and zellij sessions are listed even with no conversation, so one can be started there.
      for (const p of snap.places) {
        if ((p.kind === "tmux" || p.kind === "zellij") && !grouped.some((g) => g.key === p.key)) grouped.push({ key: p.key, masters: [] });
      }
    }

    const byConv = new Map<string, ConvItem>();
    const bySession = new Map<string, ConvItem>();
    const toItem = (n: FamilyNode, parent: GroupItem | ConvItem, group: GroupItem): ConvItem => {
      const i = info.get(n.conv.id)!;
      const runningRec = n.conv.running[0] && recordByPid.get(n.conv.running[0].pid);
      const item: ConvItem = {
        type: "conv",
        id: `${group.id}/${n.conv.id}`,
        conv: n.conv,
        title: i.title,
        cwd: i.cwd,
        sourceId: i.sourceId,
        hasTranscript: i.hasTranscript,
        transcript: i.transcript,
        record: runningRec,
        location: locationOf(n.conv),
        parkedAt: parkedOf(n.conv),
        parent,
        group,
        children: [],
      };
      byConv.set(n.conv.id, item);
      for (const m of n.conv.members) bySession.set(m, item);
      item.children = n.forks.map((f) => toItem(f, item, group));
      return item;
    };
    const roots: GroupItem[] = grouped.map(({ key, masters }) => {
      const place = snap.places.find((p) => p.key === key);
      const folder = key.startsWith("folder:") ? key.slice("folder:".length) : undefined;
      const group: GroupItem = {
        type: "group",
        id: `group:${key}`,
        kind: folder ? "folder" : place?.kind ?? "other",
        label: folder ? folderLabel(folder) : place?.name ?? "Other terminals",
        folder,
        place,
        children: [],
      };
      group.children = masters.map((m) => toItem(m, group, group));
      return group;
    });
    roots.sort(groupOrder);

    // Sub-agents of each conversation shown, from every session id it has had.
    const byFile = new Map<string, SubagentItem>();
    if (cfg.get<boolean>("showSubagents", true)) {
      const dirs = [...cwdOfDir.keys()];
      const now = Date.now();
      for (const item of byConv.values()) {
        const recs = new Map<string, SubagentRecord>();
        for (const m of item.conv.members) {
          for (const d of dirs) {
            for (const r of await this.subScanner.scan(path.join(d, m, "subagents"))) recs.set(r.agentId, r);
          }
        }
        if (!recs.size) continue;
        const drawer: SubagentsItem = { type: "subagents", id: `${item.id}/subagents`, parent: item, children: [], summary: "", running: 0 };
        const listed = [...recs.values()].map((rec) => ({
          rec,
          started: rec.started,
          status: subagentStatus({ meta: rec.meta, ended: rec.ended, runningSince: runningSince(item.conv), lastWrite: rec.lastWrite, now }),
        }));
        const { shown, earlier } = arrange(listed, RECENT_SUBAGENTS);
        const toRow = (x: (typeof listed)[number], parent: SubagentsItem | EarlierItem): SubagentItem => {
          const row: SubagentItem = { type: "subagent", id: `${item.id}/sub/${x.rec.agentId}`, parent, rec: x.rec, status: x.status, conversationTitle: item.title };
          byFile.set(x.rec.file, row);
          return row;
        };
        drawer.children = shown.map((x) => toRow(x, drawer));
        if (earlier.length) {
          const e: EarlierItem = { type: "earlier", id: `${item.id}/subagents/earlier`, parent: drawer, children: [] };
          e.children = earlier.map((x) => toRow(x, e));
          drawer.earlier = e;
        }
        drawer.summary = countLabel(listed);
        drawer.running = listed.filter((x) => isActive(x.status)).length;
        item.subagents = drawer;
      }
    }

    const signature = JSON.stringify([groupBy, scope(), roots], (k, v) => {
      if (k === "parent" || k === "group") return undefined;
      if (k === "rec") return [v.agentId, v.meta.description, v.meta.agentType];
      if (k === "record") return v ? [v.pid, v.status] : v;
      if (k === "location") return v ? [v.placeKey, v.tmux?.pane.windowIndex, v.tmux?.pane.windowName, v.zellij?.pane] : v;
      if (k === "parkedAt") return v.map((l: Location) => l.placeKey);
      if (k === "place") return v ? [v.key, v.name, v.attached] : v;
      if (k === "conv") return [v.id, v.members, v.live, v.running.length];
      return v;
    });
    this.roots = roots;
    this.byConv = byConv;
    this.bySession = bySession;
    this.byFile = byFile;
    this.snap = snap;
    if (signature !== this.signature) {
      this.signature = signature;
      this.changed.fire(undefined);
    }
  }

  async rememberFork(child: string, parent: string): Promise<void> {
    const pending = this.state.get<Record<string, string>>(PENDING_KEY, {});
    pending[child] = parent;
    await this.state.update(PENDING_KEY, pending);
  }

  async forgetFork(child: string): Promise<void> {
    const pending = this.state.get<Record<string, string>>(PENDING_KEY, {});
    if (child in pending) {
      delete pending[child];
      await this.state.update(PENDING_KEY, pending);
    }
  }

  /** The VS Code terminal a conversation runs in directly, if any. */
  async vscodeTerminalFor(c: ConvItem): Promise<vscode.Terminal | undefined> {
    if (!c.record) return undefined;
    const byPid = await terminalsByPid();
    const owner = findOwner(c.record.pid, new Set(byPid.keys()), readPpid);
    return owner === undefined ? undefined : byPid.get(owner);
  }

  /** The conversation running directly in a VS Code terminal, if any. */
  async convIn(terminal: vscode.Terminal): Promise<ConvItem | undefined> {
    const pid = await terminal.processId;
    if (pid !== undefined) {
      for (const item of this.liveItems()) {
        if (item.record && findOwner(item.record.pid, new Set([pid]), readPpid) === pid) return item;
      }
    }
    const key = this.tabs.keyOf(terminal);
    return key ? this.bySession.get(key) : undefined;
  }
}

/** When the oldest process now running a conversation started; none if it is closed. */
const runningSince = (conv: Conversation): number | undefined =>
  conv.running.length ? Math.min(...conv.running.map((p) => p.startedAt)) : undefined;

const countOpen = (c: ConvItem): number => (c.conv.live ? 1 : 0) + c.children.reduce((n, x) => n + countOpen(x), 0);

const GROUP_RANK: Record<GroupKind, number> = { folder: 0, tmux: 0, zellij: 0, vscode: 1, other: 2, background: 3 };
function groupOrder(a: GroupItem, b: GroupItem): number {
  const open = (g: GroupItem) => g.children.reduce((n, c) => n + countOpen(c), 0);
  return (
    GROUP_RANK[a.kind] - GROUP_RANK[b.kind] ||
    Number(!!b.place?.attached) - Number(!!a.place?.attached) ||
    Number(open(b) > 0) - Number(open(a) > 0) ||
    a.label.localeCompare(b.label)
  );
}

/** Every folder under ~/.claude/projects. */
async function projectDirs(): Promise<string[]> {
  try {
    return (await fs.promises.readdir(PROJECTS_DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => path.join(PROJECTS_DIR, d.name));
  } catch {
    return [];
  }
}

async function terminalsByPid(): Promise<Map<number, vscode.Terminal>> {
  const map = new Map<number, vscode.Terminal>();
  await Promise.all(
    vscode.window.terminals.map(async (t) => {
      // A terminal still starting may not have a process yet; don't let it hold up the refresh.
      const pid = await withTimeout(t.processId, 1500);
      if (pid !== undefined) map.set(pid, t);
    }),
  );
  return map;
}

function within(dir: string, cwd: string): boolean {
  const base = dir.replace(/\/+$/, "");
  return cwd === base || cwd.startsWith(base + "/");
}

function tildify(p: string): string {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

function folderLabel(folder: string): string {
  return folder === os.homedir() ? "~ (home folder)" : path.basename(folder);
}

function scope(): "workspace" | "all" {
  return vscode.workspace.getConfiguration("claudeSessions").get<"workspace" | "all">("scope", "all");
}

function claudeBin(): string {
  return vscode.workspace.getConfiguration("claudeSessions").get<string>("claudeCommand", "claude").trim() || "claude";
}

// ---------- sub-agent rows ----------

function subagentsTreeItem(s: SubagentsItem): vscode.TreeItem {
  const t = new vscode.TreeItem("Sub-agents", vscode.TreeItemCollapsibleState.Collapsed);
  t.id = s.id;
  t.description = s.summary;
  t.iconPath = new vscode.ThemeIcon("hubot");
  t.contextValue = "subagents";
  const tip = new vscode.MarkdownString();
  tip.appendMarkdown(`**Sub-agents of ${escapeMd(s.parent.title)}**\n\n`);
  tip.appendMarkdown(
    "Workers Claude started inside this conversation to do part of a task. Each one reports back to this conversation. " +
      "They are not conversations you can open, fork or talk to, so they're kept apart from forks and shown read-only.\n\n",
  );
  tip.appendMarkdown("Inside the conversation, `/tasks` lists the ones still running. Click one here to read what it did.");
  t.tooltip = tip;
  return t;
}

function earlierTreeItem(e: EarlierItem): vscode.TreeItem {
  const t = new vscode.TreeItem("Earlier", vscode.TreeItemCollapsibleState.Collapsed);
  t.id = e.id;
  t.description = `${e.children.length} older`;
  t.iconPath = new vscode.ThemeIcon("history");
  t.contextValue = "subagents.earlier";
  return t;
}

const SUBAGENT_STATUS: Record<SubagentStatus, { label: string; icon: vscode.ThemeIcon }> = {
  running: { label: "running", icon: new vscode.ThemeIcon("loading~spin") },
  quiet: { label: "running, no recent activity", icon: new vscode.ThemeIcon("watch") },
  done: { label: "done", icon: new vscode.ThemeIcon("check") },
  stopped: { label: "stopped", icon: new vscode.ThemeIcon("debug-stop") },
  unfinished: { label: "didn't finish", icon: new vscode.ThemeIcon("circle-slash") },
};

function subagentTreeItem(s: SubagentItem): vscode.TreeItem {
  const { meta } = s.rec;
  const t = new vscode.TreeItem(meta.description || s.rec.agentId.slice(0, 8), vscode.TreeItemCollapsibleState.None);
  t.id = s.id;
  const st = SUBAGENT_STATUS[s.status];
  t.description = `${typeLabel(meta.agentType)} · ${st.label}`;
  t.iconPath = st.icon;
  t.contextValue = "subagent";
  t.command = { command: "claudeSessions.openSubagent", title: "Show What It Did", arguments: [s] };
  const tip = new vscode.MarkdownString();
  tip.appendMarkdown(`**${escapeMd(meta.description || "Sub-agent")}** — ${escapeMd(typeLabel(meta.agentType))} sub-agent\n\n`);
  tip.appendMarkdown(`- Status: ${st.label}\n- Started: ${new Date(s.rec.started).toLocaleString()}\n`);
  if (s.status !== "done") tip.appendMarkdown(`- Last activity: ${new Date(s.rec.lastWrite).toLocaleString()}\n`);
  if (meta.model && meta.model !== "inherit") tip.appendMarkdown(`- Model: ${escapeMd(meta.model)}\n`);
  if (meta.parentAgentId) tip.appendMarkdown("- Started by another sub-agent\n");
  if (meta.agentType === "fork") {
    tip.appendMarkdown("\nA *fork worker* starts with a copy of the conversation, but it is a sub-agent, not a fork conversation: it reports back and ends.\n");
  }
  tip.appendMarkdown("\nClick to read its task, its steps and its report (read-only).");
  t.tooltip = tip;
  return t;
}

function statusIcon(status: string): vscode.ThemeIcon {
  switch (status) {
    case "idle":
      return new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("testing.iconPassed"));
    case "busy":
    case "shell":
      return new vscode.ThemeIcon("loading~spin");
    default:
      return new vscode.ThemeIcon("circle-filled");
  }
}

/** Where a conversation runs, said briefly; parts the group already says are left out. */
function whereLabel(loc: Location | undefined, group: GroupItem | undefined): string {
  if (!loc) return "";
  const sameGroup = group?.place?.key === loc.placeKey;
  if (loc.tmux) {
    const { pane, session } = loc.tmux;
    const win = `window ${pane.windowIndex}${pane.windowName ? ` (${pane.windowName})` : ""}`;
    return sameGroup ? win : `tmux ${session.name} · ${win}`;
  }
  if (loc.zellij) {
    const pane = loc.zellij.pane ? `pane ${loc.zellij.pane}` : "";
    return sameGroup ? pane : `zellij ${loc.zellij.session}${pane ? ` · ${pane}` : ""}`;
  }
  if (sameGroup) return "";
  switch (loc.placeKey) {
    case "vscode":
      return "VS Code terminal";
    case "background":
      return "background";
    default:
      return "terminal outside this window";
  }
}

function groupIcon(kind: GroupKind, hasConversations: boolean): vscode.ThemeIcon {
  const dim = hasConversations ? undefined : new vscode.ThemeColor("disabledForeground");
  switch (kind) {
    case "folder":
      return new vscode.ThemeIcon("folder", dim);
    case "tmux":
      return new vscode.ThemeIcon("terminal-tmux", dim);
    case "zellij":
      return new vscode.ThemeIcon("layout", dim);
    case "vscode":
      return new vscode.ThemeIcon("vscode");
    case "background":
      return new vscode.ThemeIcon("server-process");
    default:
      return new vscode.ThemeIcon("terminal");
  }
}

function groupExplanation(g: GroupItem): string {
  switch (g.kind) {
    case "folder":
      return `conversations started in \`${tildify(g.folder ?? "")}\``;
    case "tmux":
      return "conversations whose master runs in this tmux session";
    case "zellij":
      return "conversations whose master runs in this zellij session";
    case "vscode":
      return "conversations whose master runs directly in this window's terminals";
    case "background":
      return "conversations whose master runs as a background session";
    default:
      return "conversations whose master runs in a terminal outside VS Code, tmux and zellij";
  }
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, "\\$&");
}

/**
 * Read-only Markdown tabs rendered from a transcript: what a sub-agent did, or a preview of a
 * conversation. The transcript path travels in the URI's query; the URI's path is the tab title,
 * ending in .md so VS Code shows it as Markdown. Open tabs re-render when the transcript grows or
 * the status shown in them changes.
 */
class TranscriptDocs implements vscode.TextDocumentContentProvider {
  private changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  /** What each open document was rendered from: transcript size and time, and status. */
  private rendered = new Map<string, string>();

  constructor(
    readonly scheme: string,
    private render: (file: string, query: URLSearchParams) => Promise<string>,
    private status: (query: URLSearchParams) => string,
  ) {}

  uri(title: string, query: Record<string, string>): vscode.Uri {
    const name = title.replace(/[\\/:*?"<>|#%\n\r]+/g, " ").trim().slice(0, 80) || "transcript";
    return vscode.Uri.from({ scheme: this.scheme, path: `/${name}.md`, query: new URLSearchParams(query).toString() });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = new URLSearchParams(uri.query);
    const file = q.get("file") ?? "";
    this.rendered.set(uri.toString(), await this.stateOf(q));
    try {
      return await this.render(file, q);
    } catch (e) {
      return `# Transcript\n\nIt can't be read any more (${String(e)}).\n`;
    }
  }

  isOpen(): boolean {
    return vscode.workspace.textDocuments.some((d) => d.uri.scheme === this.scheme && !d.isClosed);
  }

  /** Re-renders open documents whose transcript or status changed. */
  async refreshOpen(): Promise<void> {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme !== this.scheme || doc.isClosed) continue;
      if (this.rendered.get(doc.uri.toString()) !== (await this.stateOf(new URLSearchParams(doc.uri.query)))) this.changed.fire(doc.uri);
    }
  }

  private async stateOf(q: URLSearchParams): Promise<string> {
    const st = await fs.promises.stat(q.get("file") ?? "").catch(() => undefined);
    return `${st?.mtimeMs}:${st?.size}:${this.status(q)}`;
  }
}

/** Reads the end of a file: all of it when it is small. */
async function readTail(file: string, bytes: number): Promise<{ text: string; partial: boolean }> {
  const fh = await fs.promises.open(file, "r");
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return { text: buf.toString("utf8"), partial: len < size };
  } finally {
    await fh.close();
  }
}

/** What the end-to-end test (e2e/) can reach; only returned when SESSION_TREE_E2E=1. */
export interface E2eApi {
  refresh(): Promise<void>;
  /** Every row of the sidebar, depth-first, with the item a command takes. */
  rows(): Promise<Array<{ depth: number; label: string; description: string; contextValue: string; item: unknown }>>;
  /** Answers a prompt (e.g. "showWarningMessage") with `fn` instead of showing it. */
  answer(prompt: string, fn: (...args: unknown[]) => unknown): void;
  trashDir: string;
}

export function activate(context: vscode.ExtensionContext): E2eApi | undefined {
  log = vscode.window.createOutputChannel("Session Tree", { log: true });
  context.subscriptions.push(log);
  if (process.platform !== "linux") {
    // Processes, their terminals and their tmux/zellij panes are found through /proc.
    log.warn(`Not started: ${process.platform} is not supported.`);
    void ui.showWarningMessage(
      "Session Tree works on Linux, and on Windows through WSL: open your folder in WSL and the extension runs there. This system has no /proc, which it needs.",
    );
    return;
  }
  const tabs = new TabManager(context.workspaceState);
  // Tabs VS Code brings back after a window reload are still ours.
  for (const t of vscode.window.terminals) void tabs.revive(t);
  const provider = new SessionsProvider(context.globalState, tabs);
  const view = vscode.window.createTreeView("claudeSessions.tree", { treeDataProvider: provider, showCollapseAll: true, canSelectMany: true });
  context.subscriptions.push(view);

  const updateViewDescription = () => {
    const n = provider.liveItems().length;
    view.description = n === 0 ? "none open" : n === 1 ? "1 open" : `${n} open`;
  };
  context.subscriptions.push(provider.onDidChangeTreeData(updateViewDescription));

  let debounce: NodeJS.Timeout | undefined;
  const soon = (ms = 300) => {
    clearTimeout(debounce);
    debounce = setTimeout(() => void provider.refresh(), ms);
  };
  let watcher: fs.FSWatcher | undefined;
  const watch = () => {
    if (watcher) return;
    try {
      watcher = fs.watch(SESSIONS_DIR, () => soon());
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      watcher = undefined;
    }
  };
  watch();
  const subDocs = new TranscriptDocs(
    SUBAGENT_SCHEME,
    async (file) => {
      const row = provider.subagentByFile(file);
      const meta = row?.rec.meta ?? {};
      return renderSubagent(await fs.promises.readFile(file, "utf8"), meta, {
        conversationTitle: row?.conversationTitle ?? "its conversation",
        status: row?.status ?? (meta.finished ? "done" : "unfinished"),
        formatTime: (ms) => new Date(ms).toLocaleTimeString(),
      });
    },
    (q) => provider.subagentByFile(q.get("file") ?? "")?.status ?? "",
  );
  const convDocs = new TranscriptDocs(
    CONVERSATION_SCHEME,
    async (file, q) => {
      const c = provider.forSession(q.get("id") ?? "");
      const { text, partial } = await readTail(file, PREVIEW_BYTES);
      const statusLine = c
        ? [
            c.conv.live ? statusLabel(c.record?.status) : "closed",
            c.conv.live ? whereLabel(c.location, undefined) : "",
            c.parent.type === "conv" ? `fork of ${c.parent.title}` : "",
            tildify(c.cwd),
          ]
            .filter(Boolean)
            .join(" · ")
        : "no longer in the sidebar";
      return renderConversation(text, { title: c?.title ?? q.get("title") ?? "Conversation", statusLine, formatTime: (ms) => new Date(ms).toLocaleTimeString(), partial });
    },
    (q) => {
      const c = provider.forSession(q.get("id") ?? "");
      return `${c?.conv.live}:${c?.record?.status}:${c?.title}`;
    },
  );
  for (const d of [subDocs, convDocs]) context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(d.scheme, d));
  const poll = setInterval(() => {
    watch();
    // Open transcript tabs keep updating while their conversation or sub-agent works, even with the sidebar hidden.
    const docs = [subDocs, convDocs].filter((d) => d.isOpen());
    if (view.visible || docs.length) void provider.refresh().then(() => Promise.all(docs.map((d) => d.refreshOpen())));
  }, POLL_MS);
  context.subscriptions.push({
    dispose: () => {
      clearInterval(poll);
      clearTimeout(debounce);
      watcher?.close();
    },
  });
  context.subscriptions.push(
    view.onDidChangeVisibility((e) => e.visible && void provider.refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void provider.refresh()),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("claudeSessions") && void provider.refresh()),
    vscode.window.onDidOpenTerminal((t) => {
      void tabs.revive(t);
      soon(1000);
    }),
    vscode.window.onDidCloseTerminal((t) => {
      tabs.forget(t);
      soon(800);
    }),
    vscode.window.onDidChangeActiveTerminal(async (t) => {
      if (!t || !view.visible) return;
      const item = await provider.convIn(t);
      if (item) void view.reveal(item, { select: true, focus: false }).then(undefined, () => undefined);
    }),
  );
  void provider.refresh();

  // ---------- running things ----------

  const tmux = async (args: string[]): Promise<string | undefined> => {
    const r = await runOrError("tmux", args);
    if (r.error !== undefined) {
      void ui.showErrorMessage(`tmux: ${r.error}`);
      return undefined;
    }
    return r.out ?? "";
  };

  /**
   * Shows a conversation's tmux pane in its own tab, through a view session grouped with the
   * pane's tmux session, so other tmux clients stay on whatever window they were showing.
   */
  /** The tmux server each view tab was last pointed at. */
  const viewSocket = new Map<string, string>();
  const showTmuxPane = async (
    key: string,
    title: string,
    socket: string,
    sessionId: string,
    windowIndex: string,
    pane: string,
    where?: "editor" | "panel",
  ): Promise<void> => {
    const view = viewSessionName(key);
    const line = tmuxArgs.viewLine(socket, sessionId, view, windowIndex, pane);
    const tab = tabs.get(key);
    if (tab && tabs.isOwn(tab)) {
      if (await tabs.isRunning(tab)) {
        // Its tmux client is attached. If the view still shows the conversation's pane, point it there.
        const was = viewSocket.get(key) ?? socket;
        const panes = was === socket ? await run("tmux", ["-S", socket, "list-panes", "-s", "-t", view, "-F", "#{pane_id}"]) : undefined;
        if (panes?.split("\n").includes(pane)) {
          for (const args of tmuxArgs.focusView(socket, view, windowIndex, pane)) await tmux(args);
          tab.show(false);
          return;
        }
        // The conversation now runs in another tmux session: end the old view, then start a new one.
        await run("tmux", ["-S", was, "kill-session", "-t", view]);
        if (!(await tabs.waitIdle(tab, 3000))) {
          viewSocket.set(key, socket);
          tabs.open(key, title, undefined, line, where);
          return;
        }
      }
      viewSocket.set(key, socket);
      tab.sendText(line, true); // back at its shell prompt (detached, or the view ended): attach again
      tab.show(false);
      return;
    }
    viewSocket.set(key, socket);
    tabs.open(key, title, undefined, line, where);
  };

  /**
   * Brings forward the tab this extension opened for a key. If what it ran has ended (a detach,
   * or the attach command exited), the tab is back at its shell prompt: run the line again.
   * False if there is no such tab. Nothing is ever typed into a terminal the extension didn't open.
   */
  const reshow = async (key: string, line: string): Promise<boolean> => {
    const t = tabs.get(key);
    if (!t || !tabs.isOwn(t)) return false;
    if (!(await tabs.isRunning(t))) t.sendText(line, true);
    t.show(false);
    return true;
  };

  /** Shows a whole tmux session in a tab (the group's terminal button). */
  const showTmuxSession = async (socket: string, sessionId: string, sessionName: string): Promise<void> => {
    const key = `tmux:${socket}:${sessionId}`;
    const line = tmuxArgs.attachLine(socket, sessionId);
    if (!(await reshow(key, line))) tabs.open(key, `tmux · ${sessionName}`, undefined, line);
  };

  /** Shows a zellij session in a tab, or the VS Code terminal already showing it. */
  const showZellij = async (name: string, where?: "editor" | "panel"): Promise<void> => {
    const key = `zellij:${name}`;
    if (await reshow(key, zellijArgs.attachLine(name))) return;
    const byPid = await terminalsByPid();
    const owner = zellijClientsIn(new Set(byPid.keys())).get(name);
    if (owner !== undefined) {
      byPid.get(owner)!.show(false);
      return;
    }
    tabs.open(key, `zellij · ${name}`, undefined, zellijArgs.attachLine(name), where);
  };

  /**
   * Starts a Claude command line in a place (a new tmux window, a new zellij pane, or directly
   * in a tab) and shows it in a tab. `key` names the conversation the tab belongs to.
   */
  const startIn = async (
    place: PlaceInfo | undefined,
    title: string,
    cwd: string,
    key: string,
    command: string,
    where?: "editor" | "panel",
  ): Promise<void> => {
    const dir = fs.existsSync(cwd) ? cwd : os.homedir();
    soon(1500);
    if (place?.tmux) {
      const { socket, session } = place.tmux;
      const created = parseNewPane((await tmux(tmuxArgs.newWindow(socket, session.id, dir, title))) ?? "");
      if (!created) return;
      await tmux(tmuxArgs.typeLiteral(socket, created.paneId, command));
      await tmux(tmuxArgs.pressEnter(socket, created.paneId));
      await showTmuxPane(key, title, socket, session.id, created.windowIndex, created.paneId, where);
      return;
    }
    if (place?.zellij) {
      const r = await runOrError("zellij", zellijArgs.run(place.zellij.name, dir, title, command));
      if (r.error === undefined) return showZellij(place.zellij.name, where);
      void ui.showWarningMessage(`Couldn't open a pane in zellij session "${place.zellij.name}" (${r.error}). Started it in a tab instead.`);
    }
    tabs.open(key, title, dir, command, where);
  };

  const placeOf = (loc: Location | undefined): PlaceInfo | undefined =>
    loc ? provider.snap?.places.find((p) => p.key === loc.placeKey) : undefined;
  const isMux = (p: PlaceInfo | undefined): p is PlaceInfo => !!p && (p.kind === "tmux" || p.kind === "zellij");

  /** Where new work for a conversation (fork, resume) should open: next to it, or next to its family. */
  const homeFor = (c: ConvItem): PlaceInfo | undefined => {
    // Its own tmux/zellij place, or the one a terminal it left behind is in.
    const own = firstMuxPlace([c.location, ...c.parkedAt].map(placeOf));
    if (own) return own;
    if (isMux(c.group.place)) return c.group.place;
    // Walk up to the master, then look at the family for a tmux/zellij home.
    let master: ConvItem = c;
    while (master.parent.type === "conv") master = master.parent;
    const family: ConvItem[] = [];
    const collect = (x: ConvItem) => (family.push(x), x.children.forEach(collect));
    collect(master);
    for (const x of family) {
      const p = firstMuxPlace([x.location, ...x.parkedAt].map(placeOf));
      if (p) return p;
    }
    return undefined;
  };

  // ---------- resolving what a command was invoked on ----------

  /** The latest version of a conversation item (the tree is rebuilt on every refresh). */
  const fresh = (c: ConvItem): ConvItem => provider.forSession(c.conv.id) ?? c;

  /** Conversations a command acts on: the clicked one, or all selected ones when it is among them. */
  const convTargets = (arg: Item | undefined, all: Item[] | undefined): ConvItem[] => {
    const list: Item[] = !arg ? [] : all?.length && all.includes(arg) ? all : [arg];
    return list.filter((i): i is ConvItem => i.type === "conv").map(fresh);
  };

  /** The clicked conversation, else the one in the active VS Code terminal, else a pick. */
  const pickConv = async (arg: Item | undefined, placeholder: string): Promise<ConvItem | undefined> => {
    // Invoked on a row that isn't a conversation (e.g. F2 on a folder): nothing to act on.
    if (arg) return arg.type === "conv" ? fresh(arg) : undefined;
    await provider.refresh();
    const active = vscode.window.activeTerminal && (await provider.convIn(vscode.window.activeTerminal));
    if (active) return active;
    const items = provider.liveItems();
    if (!items.length) {
      void ui.showInformationMessage("No open Claude conversations found.");
      return undefined;
    }
    const pick = await ui.showQuickPick(
      items.map((i) => ({ label: i.title, description: `${folderLabel(i.cwd)} · ${whereLabel(i.location, undefined)}`, item: i })),
      { placeHolder: placeholder },
    );
    return pick?.item;
  };

  const resumeLine = (c: ConvItem) => `cd ${shellQuote(c.cwd)} && ${resumeCommand(claudeBin(), c.sourceId)}`;

  // ---------- commands ----------

  /** Registers a command; a failure is logged and shown instead of failing silently. */
  const register = (id: string, fn: (arg?: Item, all?: Item[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (arg?: CommandArg, all?: Item[]) => {
        try {
          if (arg === SELECTION) {
            // From a key pressed in the sidebar: act on what is selected there.
            all = [...view.selection];
            if (!all.length) return;
            return await fn(all[0], all);
          }
          return await fn(arg, all);
        } catch (e) {
          log?.error(`${id} failed:`, e);
          void ui.showErrorMessage(`Session Tree: ${e instanceof Error ? e.message : String(e)}`, "Show Log").then((c) => c && log?.show());
        }
      }),
    );
  const setting = (key: string, value: unknown) =>
    vscode.workspace.getConfiguration("claudeSessions").update(key, value, vscode.ConfigurationTarget.Global);

  register("claudeSessions.refresh", () => provider.refresh());
  register("claudeSessions.showAll", () => setting("scope", "all"));
  register("claudeSessions.showWorkspace", () => setting("scope", "workspace"));
  register("claudeSessions.groupByFolder", () => setting("groupBy", "folder"));
  register("claudeSessions.groupByTerminal", () => setting("groupBy", "terminal"));

  /** Terminals moved from the panel into the editor area, so they are not moved twice. */
  const movedToEditor = new WeakSet<vscode.Terminal>();

  /** Shows a conversation in its tab: the one place every "open" goes through. */
  const starting = new StartGuard(RESUME_WAIT_MS);
  const openConversation = async (item: ConvItem, where?: "editor" | "panel"): Promise<void> => {
    let c = fresh(item);
    if (!c.conv.live) {
      // The row may be older than the last refresh: look again before starting a second Claude.
      await provider.refresh();
      c = fresh(c);
    }
    if (!c.conv.live) {
      if (!starting.begin(c.conv.id)) {
        if (!tabs.focus(c.conv.id)) void ui.showInformationMessage(`"${c.title}" is starting…`);
        return;
      }
      await startIn(homeFor(c), c.title, c.cwd, c.conv.id, resumeCommand(claudeBin(), c.sourceId), where);
      soon(1500);
      return;
    }
    starting.end(c.conv.id);
    const loc = c.location;
    if (loc?.tmux) {
      const { socket, session, pane } = loc.tmux;
      return showTmuxPane(c.conv.id, c.title, socket, session.id, pane.windowIndex, pane.paneId, where);
    }
    if (loc?.zellij) return showZellij(loc.zellij.session, where);
    if (loc?.placeKey === "background") {
      const line = attachCommand(claudeBin(), c.record?.jobId ?? c.conv.currentId);
      if (!(await reshow(c.conv.id, line))) tabs.open(c.conv.id, c.title, c.cwd, line, where);
      return;
    }
    const terminal = await provider.vscodeTerminalFor(c);
    if (terminal) {
      terminal.show(false);
      const ownTab = tabs.keyOf(terminal) !== undefined;
      if ((where ?? openIn()) === "editor" && !ownTab && !movedToEditor.has(terminal)) {
        // It runs in a terminal in the bottom panel; bring that terminal up as an editor tab.
        await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor");
        movedToEditor.add(terminal);
      }
      if (!ownTab) tabs.adopt(c.conv.id, terminal);
      return;
    }
    const choice = await ui.showInformationMessage(
      `"${c.title}" is running in a terminal outside this window (process ${c.record?.pid}), so it can't be shown here.`,
      "Fork Into a Tab",
      "Copy Resume Command",
    );
    if (choice === "Fork Into a Tab") await fork(c, undefined);
    if (choice === "Copy Resume Command") await vscode.env.clipboard.writeText(resumeLine(c));
  };

  register("claudeSessions.open", async (arg) => {
    const c = await pickConv(arg, "Conversation to open");
    if (c) await openConversation(c);
  });

  register("claudeSessions.openInPanel", async (arg) => {
    const c = await pickConv(arg, "Conversation to open");
    if (c) await openConversation(c, "panel");
  });

  register("claudeSessions.resume", async (arg) => {
    if (arg?.type === "conv") await openConversation(arg);
  });

  register("claudeSessions.attach", async (arg) => {
    if (arg?.type !== "group" || !arg.place) return;
    if (arg.place.tmux) await showTmuxSession(arg.place.tmux.socket, arg.place.tmux.session.id, arg.place.tmux.session.name);
    else if (arg.place.zellij) await showZellij(arg.place.zellij.name);
  });

  const defaultCwd = async (): Promise<string | undefined> => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 1) {
      const pick = await ui.showWorkspaceFolderPick({ placeHolder: "Folder to start the conversation in" });
      return pick?.uri.fsPath;
    }
    return folders[0]?.uri.fsPath ?? os.homedir();
  };

  /** Asks where a new conversation should run: a VS Code terminal or one of the tmux/zellij sessions. */
  const pickPlace = async (title: string): Promise<{ place?: PlaceInfo; newTmux?: boolean } | undefined> => {
    await provider.refresh();
    type Dest = vscode.QuickPickItem & { place?: PlaceInfo; newTmux?: boolean };
    const dests: Dest[] = [{ label: "$(vscode) VS Code terminal", description: "a new terminal in this window" }];
    for (const p of provider.snap?.places ?? []) {
      if (p.kind === "tmux" || p.kind === "zellij") {
        dests.push({
          label: `$(${p.kind === "tmux" ? "terminal-tmux" : "layout"}) ${p.name}`,
          description: `${p.kind} · new ${p.kind === "tmux" ? "window" : "pane"}`,
          place: p,
        });
      }
    }
    dests.push({ label: "$(add) New tmux session…", description: "start a tmux session with Claude in it", newTmux: true });
    return ui.showQuickPick(dests, { title, placeHolder: "Where should it run?" });
  };

  const newConversation = async (place: PlaceInfo | undefined, cwd: string): Promise<void> => {
    const where = place ? `${place.kind} · ${place.name}` : "a VS Code terminal";
    const name = await ui.showInputBox({
      title: `New conversation in ${where}`,
      prompt: `Name for the conversation (leave empty to let Claude name it). Folder: ${tildify(cwd)}`,
    });
    if (name === undefined) return;
    const id = randomUUID();
    await startIn(place, cleanName(name), cwd, id, newCommand(claudeBin(), id, name));
  };

  const newInNewTmux = async (cwd: string): Promise<void> => {
    const tmuxName = await ui.showInputBox({ title: "New tmux session", prompt: "Name for the tmux session" });
    if (tmuxName === undefined) return;
    const name = await ui.showInputBox({ title: "New conversation", prompt: "Name for the conversation (leave empty to let Claude name it)" });
    if (name === undefined) return;
    const socket = defaultTmuxSocket();
    const created = parseNewPane((await tmux(tmuxArgs.newSession(socket, tmuxName, cwd))) ?? "");
    if (!created) return;
    const id = randomUUID();
    await tmux(tmuxArgs.typeLiteral(socket, created.paneId, newCommand(claudeBin(), id, name)));
    await tmux(tmuxArgs.pressEnter(socket, created.paneId));
    const sessionId = ((await tmux(["-S", socket, "display-message", "-p", "-t", created.paneId, "#{session_id}"])) ?? "").trim();
    if (sessionId) await showTmuxPane(id, cleanName(name) || cleanName(tmuxName), socket, sessionId, created.windowIndex, created.paneId);
    soon(1500);
  };

  register("claudeSessions.new", async () => {
    const cwd = await defaultCwd();
    if (!cwd) return;
    const dest = await pickPlace(`New conversation in ${tildify(cwd)}`);
    if (!dest) return;
    if (dest.newTmux) await newInNewTmux(cwd);
    else await newConversation(dest.place, cwd);
  });

  register("claudeSessions.newHere", async (arg) => {
    if (arg?.type === "group" && arg.kind === "folder" && arg.folder) {
      const dest = await pickPlace(`New conversation in ${tildify(arg.folder)}`);
      if (!dest) return;
      return dest.newTmux ? newInNewTmux(arg.folder) : newConversation(dest.place, arg.folder);
    }
    if (arg?.type === "group" && isMux(arg.place)) {
      const dir = arg.place.tmux?.session.path;
      const cwd = dir && fs.existsSync(dir) ? dir : await defaultCwd();
      return cwd ? newConversation(arg.place, cwd) : undefined; // undefined: the folder pick was cancelled
    }
    if (arg?.type === "group") {
      const cwd = await defaultCwd();
      return cwd ? newConversation(undefined, cwd) : undefined;
    }
    return vscode.commands.executeCommand("claudeSessions.new");
  });

  const fork = async (c: ConvItem, place: PlaceInfo | undefined): Promise<void> => {
    const name = await ui.showInputBox({
      title: `Fork "${c.title}"`,
      prompt: `Name for the fork. It starts with this conversation's history and will be listed under it${place ? `; it opens in ${place.kind} · ${place.name}` : ""}.`,
      value: `${c.title} (fork)`,
    });
    if (name === undefined) return;
    const id = randomUUID();
    await provider.rememberFork(id, c.sourceId);
    await startIn(place, cleanName(name), c.cwd, id, forkCommand(claudeBin(), c.sourceId, id, name));
    setTimeout(() => {
      const file = path.join(PROJECTS_DIR, projectSlug(c.cwd), id + ".jsonl");
      if (!fs.existsSync(file) && !provider.forSession(id)?.conv.live) void provider.forgetFork(id).then(() => provider.refresh());
    }, 5 * 60_000);
  };

  register("claudeSessions.fork", async (arg) => {
    const c = await pickConv(arg, "Conversation to fork");
    if (!c) return;
    if (!c.hasTranscript) {
      // Claude writes a conversation down only after its first message; until then there is nothing to copy.
      const parent = c.parent.type === "conv" ? c.parent : undefined;
      const choice = await ui.showWarningMessage(
        `"${c.title}" has no messages yet, so there is nothing to fork. Send it a message first${parent ? `, or fork "${parent.title}" instead` : ""}.`,
        ...(parent ? [`Fork "${parent.title}"`] : []),
      );
      if (parent && choice) await fork(parent, homeFor(parent));
      return;
    }
    await fork(c, homeFor(c));
  });

  register("claudeSessions.rename", async (arg) => {
    const c = await pickConv(arg, "Conversation to rename");
    if (!c) return;
    if (!c.conv.live || !c.record) {
      void ui.showWarningMessage("This conversation is closed. Resume it first, then rename it.");
      return;
    }
    const loc = c.location;
    let send: ((text: string) => Promise<boolean>) | undefined;
    let cannot: string | undefined;
    if (loc?.tmux) {
      const { socket, pane } = loc.tmux;
      send = async (text) =>
        (await tmux(tmuxArgs.typeLiteral(socket, pane.paneId, text))) !== undefined && (await tmux(tmuxArgs.pressEnter(socket, pane.paneId))) !== undefined;
    } else if (loc?.zellij) {
      const { session, pane } = loc.zellij;
      if (pane && (await zellijCanTypeIntoPane())) {
        send = async (text) => {
          const a = await runOrError("zellij", zellijArgs.writeChars(session, pane, text));
          const b = a.error === undefined ? await runOrError("zellij", zellijArgs.writeChars(session, pane, "\r")) : a;
          if (b.error !== undefined) void ui.showErrorMessage(`zellij: ${b.error}`);
          return b.error === undefined;
        };
      } else {
        cannot = "This zellij version can't type into a specific pane. Type /rename in the conversation's pane.";
      }
    } else if (loc?.placeKey === "background") {
      cannot = "Background conversations can't be renamed from here. Open it (terminal button), then type /rename.";
    } else {
      const terminal = await provider.vscodeTerminalFor(c);
      if (terminal) {
        send = async (text) => {
          // Enter on its own, as for tmux: in one write Claude Code may take it as pasted text.
          terminal.sendText(text, false);
          await new Promise((r) => setTimeout(r, 150));
          terminal.sendText("\r", false);
          return true;
        };
      } else {
        cannot = `"${c.title}" is running outside this window, so it can't be renamed from here. Type /rename in its own terminal.`;
      }
    }
    if (!send) {
      void ui.showWarningMessage(cannot!);
      return;
    }
    const name = await ui.showInputBox({
      title: `Rename "${c.title}"`,
      value: c.title,
      validateInput: (v) => (cleanName(v) ? undefined : "Enter a name"),
    });
    if (name === undefined) return;
    await provider.refresh();
    const status = provider.forSession(c.conv.id)?.record?.status;
    if (status === "busy" || status === "shell") {
      void ui.showWarningMessage(`"${c.title}" is working right now. Rename it once it is waiting for you.`);
      return;
    }
    if (await send(renameText(name))) {
      await tabs.rename(c.conv.id, cleanName(name));
      soon(1200);
    }
  });

  const showPreview = async (c: ConvItem): Promise<void> => {
    if (!c.transcript) {
      void ui.showInformationMessage(`"${c.title}" has no messages yet, so there is nothing to preview.`);
      return;
    }
    const doc = await vscode.workspace.openTextDocument(convDocs.uri(c.title, { file: c.transcript, id: c.conv.id, title: c.title }));
    if (doc.languageId !== "markdown") await vscode.languages.setTextDocumentLanguage(doc, "markdown");
    await vscode.window.showTextDocument(doc, { preview: true });
  };

  register("claudeSessions.preview", async (arg) => {
    const c = arg?.type === "conv" ? fresh(arg) : await pickAnyConv("Conversation to preview");
    if (c) await showPreview(c);
  });

  /** ▶ in a preview tab's title bar: open the conversation, or resume it if it is closed. */
  register("claudeSessions.openFromPreview", async () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== CONVERSATION_SCHEME) return;
    const c = provider.forSession(new URLSearchParams(uri.query).get("id") ?? "");
    if (!c) {
      void ui.showWarningMessage("This conversation is no longer in the sidebar.");
      return;
    }
    await openConversation(c);
  });

  register("claudeSessions.openSubagent", async (arg) => {
    if (arg?.type !== "subagent") return;
    const doc = await vscode.workspace.openTextDocument(subDocs.uri(arg.rec.meta.description || `sub-agent ${arg.rec.agentId.slice(0, 8)}`, { file: arg.rec.file }));
    if (doc.languageId !== "markdown") await vscode.languages.setTextDocumentLanguage(doc, "markdown");
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  /** Every conversation in the sidebar as one searchable list; picking one opens it like a click does. */
  register("claudeSessions.switch", async () => {
    await provider.refresh();
    const groups = provider.roots.map((g) => {
      const convs: SwitchConv[] = [];
      const add = (c: ConvItem) => {
        convs.push({
          id: c.conv.id,
          title: c.title,
          parentTitle: c.parent.type === "conv" ? c.parent.title : undefined,
          live: c.conv.live,
          status: c.record?.status,
          where: whereLabel(c.location, c.group),
        });
        c.children.forEach(add);
      };
      g.children.forEach(add);
      const label = g.kind === "tmux" || g.kind === "zellij" ? `${g.kind} · ${g.label}` : g.label;
      return { label, convs };
    });
    const items = switcherItems(groups).map((i) =>
      i.kind === "separator"
        ? { label: i.label, kind: vscode.QuickPickItemKind.Separator }
        : { label: i.label, description: i.description, detail: i.detail, id: i.id },
    );
    if (!items.length) {
      void ui.showInformationMessage("No Claude conversations to switch to.");
      return;
    }
    const pick = await ui.showQuickPick(items, {
      title: "Switch Conversation",
      placeHolder: "Type to filter by name, fork, status or where it runs",
      matchOnDescription: true,
      matchOnDetail: true,
    });
    const c = pick && "id" in pick && pick.id ? provider.forSession(pick.id) : undefined;
    if (c) await openConversation(c);
  });

  // ---------- stopping and deleting ----------

  const claudeProgram = (): string => claudeBin().split(/\s+/)[0] || "claude";
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const nameOf = (cs: ConvItem[]): string => (cs.length === 1 ? `"${cs[0].title}"` : `${cs.length} conversations`);

  /** Waits for processes to exit; resolves to the ones still running when time is up. */
  const waitGone = async (pids: number[], ms: number): Promise<number[]> => {
    const deadline = Date.now() + ms;
    let left = pids.filter(pidAlive);
    while (left.length && Date.now() < deadline) {
      await sleep(200);
      left = left.filter(pidAlive);
    }
    return left;
  };

  /**
   * Stops conversations: background ones with `claude stop`, others with SIGTERM (Claude saves and
   * exits, leaving its terminal at the shell). Offers a force stop if one hangs. True when all stopped.
   */
  const stopConversations = async (convs: ConvItem[]): Promise<boolean> => {
    const procs = convs.flatMap((c) => c.conv.running);
    for (const a of stopActions(procs)) {
      if (a.kind === "job") {
        const r = await runOrError(claudeProgram(), ["stop", a.short], 15_000);
        if (r.error !== undefined) log?.warn(`claude stop ${a.short}: ${r.error}`);
      } else {
        try {
          process.kill(a.pid, "SIGTERM");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") log?.warn(`Couldn't signal process ${a.pid}:`, e);
        }
      }
    }
    let left = await waitGone(
      procs.map((p) => p.pid),
      10_000,
    );
    if (left.length) {
      const stuck = convs.filter((c) => c.conv.running.some((p) => left.includes(p.pid)));
      const choice = await ui.showWarningMessage(
        `${nameOf(stuck)} didn't stop within 10 seconds.`,
        { modal: true, detail: "Force stopping ends the process at once; whatever it hasn't saved yet is lost." },
        "Force Stop",
      );
      if (choice !== "Force Stop") return false;
      for (const pid of left) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      left = await waitGone(left, 3000);
    }
    soon(200);
    return left.length === 0;
  };

  register("claudeSessions.stop", async (arg, all) => {
    let targets = convTargets(arg, all).filter((c) => c.conv.live);
    if (!arg) {
      const c = await pickConv(undefined, "Conversation to stop");
      targets = c ? [c] : [];
    }
    if (!targets.length) return;
    const busy = targets.filter((c) => c.record?.status === "busy" || c.record?.status === "shell");
    if (targets.length > 1 || busy.length) {
      const detail = [
        busy.length ? `${nameOf(busy)} ${busy.length === 1 ? "is" : "are"} working right now; the current step is interrupted.` : "",
        "A stopped conversation can be resumed later.",
      ]
        .filter(Boolean)
        .join("\n\n");
      if ((await ui.showWarningMessage(`Stop ${nameOf(targets)}?`, { modal: true, detail }, "Stop")) !== "Stop") return;
    }
    if (!(await stopConversations(targets))) return;
    await provider.refresh();
    if (targets.length > 1) {
      void ui.showInformationMessage(`Stopped ${nameOf(targets)}.`);
      return;
    }
    const [c] = targets;
    if ((await ui.showInformationMessage(`Stopped "${c.title}".`, "Resume")) === "Resume") {
      // A master with no open forks leaves the sidebar once stopped; resume it from what we knew.
      await openConversation(provider.forSession(c.conv.id) ?? { ...c, conv: { ...c.conv, live: false, running: [] } });
    }
  });

  const readJobs = async (): Promise<JobInfo[]> => {
    const out: JobInfo[] = [];
    for (const short of await fs.promises.readdir(JOBS_DIR).catch(() => [] as string[])) {
      try {
        const st = JSON.parse(await fs.promises.readFile(path.join(JOBS_DIR, short, "state.json"), "utf8"));
        out.push({ short, sessionId: st.sessionId, resumeSessionId: st.resumeSessionId });
      } catch {
        // not a job, or being written
      }
    }
    return out;
  };

  const restore = async (dir: string, titles: string[]): Promise<void> => {
    const r = await restoreFromTrash(dir);
    await provider.refresh();
    const what = titles.length === 1 ? `"${titles[0]}"` : `${titles.length} conversations`;
    if (r.skipped.length) {
      void ui.showWarningMessage(
        `Restored ${what}, except ${r.skipped.length} item(s) that exist again at their old place. They are still in ${dir}.`,
      );
    } else {
      void ui.showInformationMessage(`Restored ${what}. \`claude --resume\` lists ${titles.length === 1 ? "it" : "them"} again.`);
    }
  };

  /** Deletes conversations together with their forks, after asking; the files go to the trash. */
  const deleteConversations = async (roots: ConvItem[]): Promise<void> => {
    const seen = new Set<string>();
    const all = roots.flatMap((r) => subtree(r, (c) => c.children)).filter((c) => !seen.has(c.conv.id) && !!seen.add(c.conv.id));
    if (!all.length) return;
    const running = all.filter((c) => c.conv.live);
    const rootIds = new Set(roots.map((r) => r.conv.id));
    const lines = all.slice(0, 8).map((c) => `• ${c.title}${c.conv.live ? "  (running: stopped first)" : ""}`);
    if (all.length > 8) lines.push(`• and ${all.length - 8} more`);
    const detail = [
      lines.join("\n"),
      all.some((c) => !rootIds.has(c.conv.id)) ? "Forks are deleted together with the conversation they were forked from." : "",
      'Transcripts, sub-agents and file history move to the Session Tree trash. Undo right after, or later with "Restore Deleted Conversation".',
    ]
      .filter(Boolean)
      .join("\n\n");
    const action = running.length ? "Stop and Delete" : "Delete";
    if ((await ui.showWarningMessage(`Delete ${nameOf(all)}?`, { modal: true, detail }, action)) !== action) return;
    if (running.length && !(await stopConversations(running))) return;

    // Take them off Claude Code's background list, as `claude rm` does; it refuses when a worktree has unsaved work.
    const ids = all.flatMap((c) => c.conv.members);
    for (const short of jobsFor(ids, await readJobs())) {
      const r = await runOrError(claudeProgram(), ["rm", short], 30_000);
      if (r.error !== undefined) throw new Error(`Claude Code wouldn't remove background session ${short} from its list, so nothing was deleted. ${r.error}`);
    }
    const dirs = await projectDirs();
    const paths = ids.flatMap((id) => sessionPaths(CLAUDE_DIR, dirs, id, fs.existsSync));
    const titles = all.map((c) => c.title);
    const entry = await moveToTrash(TRASH_DIR, titles, ids, paths);
    log?.info(`Deleted ${titles.join(", ")}: ${paths.length} item(s) moved to ${entry.dir}`);
    for (const c of all) {
      for (const m of c.conv.members) await provider.forgetFork(m);
      tabs.close(c.conv.id);
    }
    await provider.refresh();
    if ((await ui.showInformationMessage(`Deleted ${nameOf(all)}.`, "Undo")) === "Undo") await restore(entry.dir, titles);
  };

  /** Any conversation in the sidebar, by name. */
  const pickAnyConv = async (placeholder: string): Promise<ConvItem | undefined> => {
    await provider.refresh();
    const items = provider.allItems();
    if (!items.length) {
      void ui.showInformationMessage("No Claude conversations in the sidebar.");
      return undefined;
    }
    const pick = await ui.showQuickPick(
      items.map((i) => ({
        label: `${i.conv.live ? "$(circle-filled)" : "$(history)"} ${i.title}`,
        description: i.parent.type === "conv" ? `fork of ${i.parent.title}` : folderLabel(i.cwd),
        item: i,
      })),
      { placeHolder: placeholder, matchOnDescription: true },
    );
    return pick?.item;
  };

  register("claudeSessions.delete", async (arg, all) => {
    let targets = convTargets(arg, all);
    if (!arg) {
      const c = await pickAnyConv("Conversation to delete");
      targets = c ? [c] : [];
    }
    await deleteConversations(targets);
  });

  register("claudeSessions.deleteClosedForks", async (arg) => {
    if (arg?.type !== "conv") return;
    const c = fresh(arg);
    const forks = closedForks(c, (x) => x.children, (x) => x.conv.live);
    if (!forks.length) {
      void ui.showInformationMessage(`"${c.title}" has no closed forks.`);
      return;
    }
    await deleteConversations(forks);
  });

  register("claudeSessions.restore", async () => {
    const entries = await listTrash(TRASH_DIR);
    if (!entries.length) {
      void ui.showInformationMessage("Nothing has been deleted from Session Tree.");
      return;
    }
    const pick = await ui.showQuickPick(
      entries.map((e) => ({
        label: e.manifest.titles.length === 1 ? e.manifest.titles[0] : `${e.manifest.titles[0]} and ${e.manifest.titles.length - 1} more`,
        description: `deleted ${new Date(e.manifest.deletedAt).toLocaleString()}`,
        detail: e.manifest.titles.length > 1 ? e.manifest.titles.join(" · ") : undefined,
        entry: e,
      })),
      { title: "Restore Deleted Conversation", placeHolder: "Deleted conversations, newest first" },
    );
    if (pick) await restore(pick.entry.dir, pick.entry.manifest.titles);
  });

  register("claudeSessions.emptyTrash", async () => {
    const entries = await listTrash(TRASH_DIR);
    if (!entries.length) {
      void ui.showInformationMessage("The Session Tree trash is empty.");
      return;
    }
    const n = entries.reduce((k, e) => k + e.manifest.titles.length, 0);
    const ok = await ui.showWarningMessage(
      `Permanently delete ${n} conversation${n === 1 ? "" : "s"} in the trash?`,
      { modal: true, detail: `They can't be restored afterwards. Trash folder: ${TRASH_DIR}` },
      "Delete Permanently",
    );
    if (ok !== "Delete Permanently") return;
    for (const e of entries) await fs.promises.rm(e.dir, { recursive: true, force: true });
    log?.info(`Emptied the trash: ${n} conversation(s)`);
    void ui.showInformationMessage("The Session Tree trash is empty.");
  });

  register("claudeSessions.copyId", async (arg) => {
    // The newest id with a transcript: the one `claude --resume` accepts.
    if (arg?.type === "conv") await vscode.env.clipboard.writeText(fresh(arg).sourceId);
  });
  register("claudeSessions.copyResume", async (arg) => {
    if (arg?.type === "conv") await vscode.env.clipboard.writeText(resumeLine(arg));
  });

  if (process.env.SESSION_TREE_E2E !== "1") return undefined;
  const rows: E2eApi["rows"] = async () => {
    const out: Awaited<ReturnType<E2eApi["rows"]>> = [];
    const walk = async (items: Item[], depth: number): Promise<void> => {
      for (const item of items) {
        const t = provider.getTreeItem(item);
        const label = typeof t.label === "string" ? t.label : t.label?.label ?? "";
        out.push({ depth, label, description: String(t.description ?? ""), contextValue: t.contextValue ?? "", item });
        await walk(await provider.getChildren(item), depth + 1);
      }
    };
    await walk(await provider.getChildren(undefined), 0);
    return out;
  };
  return { refresh: () => provider.refresh(), rows, answer: (prompt, fn) => promptAnswers.set(prompt, fn), trashDir: TRASH_DIR };
}

export function deactivate(): void {}
