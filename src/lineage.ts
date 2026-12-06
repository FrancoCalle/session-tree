import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Links } from "./conversations";
import { isSessionId } from "./remove";

/**
 * Claude Code writes a `derived-from` line near the top of each transcript listing how the
 * session came to be, each step appended to the list its source had. Steps that start a session
 * as a copy of another are "fork" and "background" (a fork started as a background job);
 * "subprocess" (launched by) and "resume"/"compact" (itself) are not copies.
 */
const COPY_STEPS = new Set(["fork", "background"]);

/** The sessions this one is a copy of, nearest first: the direct parent, then its ancestors. */
export function parentsFromDerivedLine(line: string): string[] {
  let d: any;
  try {
    d = JSON.parse(line);
  } catch {
    return [];
  }
  if (d?.type !== "derived-from" || !Array.isArray(d.sessions)) return [];
  const out: string[] = [];
  for (const s of [...d.sessions].reverse()) {
    if (COPY_STEPS.has(s?.via) && typeof s.id === "string" && s.id !== d.sessionId && !out.includes(s.id)) out.push(s.id);
  }
  return out;
}

export function parentFromDerivedLine(line: string): string | undefined {
  return parentsFromDerivedLine(line)[0];
}

const DERIVED = '{"type":"derived-from"';
const CONTINUED = '{"type":"continued-in"';

/** Link lines in a piece of transcript text: the first derived-from and the last continued-in. */
export function scanLinkLines(text: string): { forkParent?: string; earlierForkParents?: string[]; continuedIn?: string; derivedSeen: boolean } {
  let forkParent: string | undefined;
  let earlierForkParents: string[] | undefined;
  let continuedIn: string | undefined;
  let derivedSeen = false;
  for (const line of text.split("\n")) {
    if (!derivedSeen && line.startsWith(DERIVED)) {
      derivedSeen = true;
      const parents = parentsFromDerivedLine(line);
      forkParent = parents[0];
      if (parents.length > 1) earlierForkParents = parents.slice(1);
    } else if (line.startsWith(CONTINUED)) {
      try {
        const d = JSON.parse(line);
        if (typeof d.continuedInSessionId === "string") continuedIn = d.continuedInSessionId;
      } catch {
        /* partial line */
      }
    }
  }
  return { forkParent, ...(earlierForkParents ? { earlierForkParents } : {}), continuedIn, derivedSeen };
}

/** Folder name Claude Code uses under ~/.claude/projects for a working directory. */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

interface FileState {
  /** Bytes read so far, always at a line start. */
  offset: number;
  derivedSeen: boolean;
  forkParent?: string;
  earlierForkParents?: string[];
  continuedIn?: string;
  created: number;
}

const CHUNK = 8 << 20;
/**
 * A transcript seen for the first time is read only this far from its start and end when it is
 * larger than both together: a fork's link is written when the fork starts, and a
 * `continued-in` line when the conversation moves on, after which the file stops growing.
 * (Later `derived-from` lines only record the conversation's own resumes and compactions.)
 */
const EDGE = 1 << 20;
const MARK_DERIVED = Buffer.from('"type":"derived-from"');
const MARK_CONTINUED = Buffer.from('"type":"continued-in"');

/**
 * Links (fork parent, continued-in) for every transcript in the given project folders.
 * Each file is read once in full, then only the lines appended since the last scan.
 */
export class LinkScanner {
  private files = new Map<string, FileState>();
  /** Bytes read from transcripts so far. */
  bytesRead = 0;

  async scan(projectDirs: string[]): Promise<Map<string, Links>> {
    const out = new Map<string, Links>();
    for (const dir of projectDirs) {
      let names: string[];
      try {
        names = await fsp.readdir(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        // <session id>.jsonl only: Claude Code also leaves copies like <id>.orphaned-<n>-<hex>.jsonl.
        if (!n.endsWith(".jsonl") || !isSessionId(n.slice(0, -".jsonl".length))) continue;
        const file = path.join(dir, n);
        const st = await this.update(file);
        if (st) out.set(n.slice(0, -".jsonl".length), { forkParent: st.forkParent, earlierForkParents: st.earlierForkParents, continuedIn: st.continuedIn, created: st.created });
      }
    }
    return out;
  }

  /** First look at a large transcript: its start (fork link) and end (continued-in); later reads go on from the end. */
  private async readEdges(file: string, size: number, st: FileState): Promise<void> {
    let fh: fsp.FileHandle | undefined;
    try {
      fh = await fsp.open(file, "r");
      const head = Buffer.alloc(EDGE);
      const h = await fh.read(head, 0, EDGE, 0);
      const tailStart = size - EDGE;
      const tail = Buffer.alloc(EDGE);
      const t = await fh.read(tail, 0, EDGE, tailStart);
      this.bytesRead += h.bytesRead + t.bytesRead;
      const headLines = head.subarray(0, head.subarray(0, h.bytesRead).lastIndexOf(10) + 1).toString("utf8");
      const fromHead = scanLinkLines(headLines);
      st.forkParent = fromHead.forkParent;
      st.earlierForkParents = fromHead.earlierForkParents;
      st.derivedSeen = true;
      // Whole lines only: skip the cut-off first one, and leave an unfinished last one for the next read.
      const begin = tail.indexOf(10) + 1;
      const end = tail.subarray(0, t.bytesRead).lastIndexOf(10) + 1;
      if (begin > 0 && end > begin) {
        const fromTail = scanLinkLines(tail.subarray(begin, end).toString("utf8"));
        if (fromTail.continuedIn) st.continuedIn = fromTail.continuedIn;
      }
      st.offset = end > 0 ? tailStart + end : size;
    } catch {
      // unreadable right now: fall back to reading it whole
      st.offset = 0;
      st.derivedSeen = false;
    } finally {
      await fh?.close();
    }
  }

  private async update(file: string): Promise<FileState | undefined> {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(file);
    } catch {
      return undefined;
    }
    let st = this.files.get(file);
    if (!st || stat.size < st.offset) {
      st = { offset: 0, derivedSeen: false, created: stat.birthtimeMs || stat.mtimeMs };
      this.files.set(file, st);
      if (stat.size > 2 * EDGE) await this.readEdges(file, stat.size, st);
    }
    if (stat.size === st.offset) return st;
    let fh: fsp.FileHandle | undefined;
    try {
      fh = await fsp.open(file, "r");
      while (st.offset < stat.size) {
        const len = Math.min(CHUNK, stat.size - st.offset);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, st.offset);
        this.bytesRead += bytesRead;
        const data = buf.subarray(0, bytesRead);
        let end = data.lastIndexOf(10) + 1;
        if (end === 0) {
          // A line longer than a chunk, or an unfinished last line: wait for more unless the chunk is full.
          if (bytesRead < CHUNK) break;
          end = bytesRead;
        }
        const piece = data.subarray(0, end);
        if ((!st.derivedSeen && piece.includes(MARK_DERIVED)) || piece.includes(MARK_CONTINUED)) {
          const found = scanLinkLines(piece.toString("utf8"));
          if (!st.derivedSeen && found.derivedSeen) {
            st.derivedSeen = true;
            st.forkParent = found.forkParent;
            st.earlierForkParents = found.earlierForkParents;
          }
          if (found.continuedIn) st.continuedIn = found.continuedIn;
        }
        st.offset += end;
      }
    } catch {
      /* unreadable right now; try again next scan */
    } finally {
      await fh?.close();
    }
    return st;
  }
}

/** The parent of a running fork, from its command line (`--resume <id> --fork-session`). */
export function forkParentFromArgv(argv: string[]): string | undefined {
  if (!argv.includes("--fork-session")) return undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--resume=")) return a.slice("--resume=".length) || undefined;
    if (a === "--resume" || a === "-r") {
      const next = argv[i + 1];
      return next && !next.startsWith("-") ? next : undefined;
    }
  }
  return undefined;
}

export function readArgv(pid: number): string[] {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}
