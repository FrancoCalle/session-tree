import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";

/**
 * Sub-agents: workers Claude starts inside a conversation (the Agent tool) to do part of a
 * task. They report back to the conversation that started them and can't be talked to from
 * outside it, so the sidebar shows them read-only, apart from forks.
 *
 * Claude Code keeps each one next to its conversation's transcript:
 *   ~/.claude/projects/<folder>/<session id>/subagents/agent-<id>.jsonl      what it did
 *   ~/.claude/projects/<folder>/<session id>/subagents/agent-<id>.meta.json  type, task name, finished
 */

export interface SubagentMeta {
  agentType?: string;
  description?: string;
  /** The Agent tool call that started it. */
  toolUseId?: string;
  finished?: boolean;
  stoppedByUser?: boolean;
  model?: string;
  /** Set when another sub-agent started this one. */
  parentAgentId?: string;
}

export function parseMeta(text: string): SubagentMeta {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as SubagentMeta) : {};
  } catch {
    return {};
  }
}

export interface Entry {
  type?: string;
  isMeta?: boolean;
  timestamp?: string;
  message?: { content?: unknown; stop_reason?: string | null };
}

export interface Block {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

/** Transcript lines, skipping any that don't parse (such as a cut-off first line of a tail). */
export function entries(text: string): Entry[] {
  const out: Entry[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l);
      if (v && typeof v === "object") out.push(v as Entry);
    } catch {
      // partial or foreign line
    }
  }
  return out;
}

export function blocks(e: Entry): Block[] {
  const c = e.message?.content;
  if (typeof c === "string") return [{ type: "text", text: c }];
  return Array.isArray(c) ? (c.filter((b) => b && typeof b === "object") as Block[]) : [];
}

export const HANDBACK = "SubagentHandback";
const END_STOPS = new Set(["end_turn", "stop_sequence"]);

/** Whether the end of a sub-agent's transcript shows it finished: it handed back its report, or ended its turn. */
export function endedFromTail(tail: string): boolean {
  let ended = false;
  for (const e of entries(tail)) {
    const bs = blocks(e);
    if (e.type === "assistant") {
      if (bs.some((b) => b.type === "tool_use" && b.name === HANDBACK)) ended = true;
      else if (END_STOPS.has(e.message?.stop_reason ?? "")) ended = true;
      else if (bs.some((b) => b.type === "tool_use")) ended = false;
    } else if (e.type === "user" && !e.isMeta) {
      // Tool results don't change anything; a new instruction means it is working again.
      if (!bs.length || !bs.every((b) => b.type === "tool_result")) ended = false;
    }
  }
  return ended;
}

/** When the transcript starts: its first line's timestamp. */
export function firstTimestamp(head: string): number | undefined {
  const first = entries(head.split("\n")[0] ?? "")[0];
  const t = first?.timestamp ? Date.parse(first.timestamp) : NaN;
  return Number.isNaN(t) ? undefined : t;
}

export type SubagentStatus = "running" | "quiet" | "done" | "stopped" | "unfinished";

/** No write for this long while its conversation is open: it may be waiting on a long command, or gone. */
export const QUIET_AFTER_MS = 10 * 60_000;

export function subagentStatus(s: {
  meta: SubagentMeta;
  ended: boolean;
  /** When the process now running the conversation started; none if the conversation is closed. */
  runningSince: number | undefined;
  lastWrite: number;
  now: number;
}): SubagentStatus {
  if (s.meta.stoppedByUser) return "stopped";
  if (s.meta.finished || s.ended) return "done";
  // A sub-agent runs inside its conversation's process: one silent since before that process started is gone.
  if (s.runningSince === undefined || s.lastWrite < s.runningSince) return "unfinished";
  return s.now - s.lastWrite < QUIET_AFTER_MS ? "running" : "quiet";
}

export const isActive = (status: SubagentStatus): boolean => status === "running" || status === "quiet";

/** Running ones first, newest first; then the `cap` most recent others. The rest go in `earlier`. */
export function arrange<T extends { status: SubagentStatus; started: number }>(list: T[], cap: number): { shown: T[]; earlier: T[] } {
  const newestFirst = (a: T, b: T) => b.started - a.started;
  const active = list.filter((s) => isActive(s.status)).sort(newestFirst);
  const rest = list.filter((s) => !isActive(s.status)).sort(newestFirst);
  return { shown: [...active, ...rest.slice(0, cap)], earlier: rest.slice(cap) };
}

export function countLabel(list: Array<{ status: SubagentStatus }>): string {
  const running = list.filter((s) => isActive(s.status)).length;
  const count = (status: SubagentStatus) => list.filter((s) => s.status === status).length;
  const [done, stopped, unfinished] = [count("done"), count("stopped"), count("unfinished")];
  return [
    running ? `${running} running` : "",
    done ? `${done} done` : "",
    stopped ? `${stopped} stopped` : "",
    unfinished ? `${unfinished} didn't finish` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function typeLabel(agentType: string | undefined): string {
  if (!agentType) return "sub-agent";
  return agentType === "fork" ? "fork worker" : agentType;
}

// ---------- reading them from disk ----------


export interface SubagentRecord {
  agentId: string;
  /** The transcript, agent-<id>.jsonl. */
  file: string;
  meta: SubagentMeta;
  /** The transcript shows it finished. */
  ended: boolean;
  started: number;
  lastWrite: number;
}

const TAIL_BYTES = 256 * 1024;
const HEAD_BYTES = 64 * 1024;

async function readSlice(file: string, from: "start" | "end", bytes: number, size: number): Promise<string> {
  const fh = await fsp.open(file, "r");
  try {
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, from === "start" ? 0 : size - len);
    return buf.toString("utf8");
  } finally {
    await fh.close();
  }
}

/** Lists the sub-agents in `<session>/subagents` folders, re-reading a sub-agent only when its files change. */
export class SubagentScanner {
  private cache = new Map<string, { key: string; rec: SubagentRecord }>();

  async scan(dir: string): Promise<SubagentRecord[]> {
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return [];
    }
    const out: SubagentRecord[] = [];
    for (const name of names) {
      const m = /^agent-(.+)\.jsonl$/.exec(name);
      if (!m) continue;
      const file = nodePath.join(dir, name);
      const metaFile = nodePath.join(dir, `agent-${m[1]}.meta.json`);
      try {
        const st = await fsp.stat(file);
        const metaSt = await fsp.stat(metaFile).catch(() => undefined);
        const key = `${st.mtimeMs}:${st.size}:${metaSt?.mtimeMs ?? 0}`;
        const hit = this.cache.get(file);
        if (hit?.key === key) {
          out.push(hit.rec);
          continue;
        }
        const meta = metaSt ? parseMeta(await fsp.readFile(metaFile, "utf8")) : {};
        const ended = meta.finished || meta.stoppedByUser ? true : endedFromTail(await readSlice(file, "end", TAIL_BYTES, st.size));
        const started = hit?.rec.started ?? firstTimestamp(await readSlice(file, "start", HEAD_BYTES, st.size)) ?? (st.birthtimeMs || st.mtimeMs);
        const rec: SubagentRecord = { agentId: m[1], file, meta, ended, started, lastWrite: st.mtimeMs };
        this.cache.set(file, { key, rec });
        out.push(rec);
      } catch {
        // removed while we looked
      }
    }
    return out;
  }
}
