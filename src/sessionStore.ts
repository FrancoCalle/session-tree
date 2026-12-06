import * as fs from "node:fs/promises";
import * as path from "node:path";

/** One running Claude Code session, as written to ~/.claude/sessions/<pid>.json. */
export interface SessionRecord {
  pid: number;
  sessionId: string;
  cwd: string;
  startedAt: number;
  kind?: string;
  entrypoint?: string;
  name?: string;
  nameSource?: string;
  status?: string;
  /** Start time of the process (field 22 of /proc/<pid>/stat) when the record was written. */
  procStart?: string;
  /** Background job this process runs (jobs/<jobId>/state.json); can differ from the session id. */
  jobId?: string;
  /** Set on a terminal session whose conversation was moved to this background job. */
  parkedJobId?: string;
}

export function parseSessionRecord(text: string): SessionRecord | undefined {
  let d: any;
  try {
    d = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!d || typeof d.pid !== "number" || typeof d.sessionId !== "string" || typeof d.cwd !== "string") {
    return undefined;
  }
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return {
    pid: d.pid,
    sessionId: d.sessionId,
    cwd: d.cwd,
    startedAt: typeof d.startedAt === "number" ? d.startedAt : 0,
    kind: str(d.kind),
    entrypoint: str(d.entrypoint),
    name: str(d.name),
    nameSource: str(d.nameSource),
    status: str(d.status),
    procStart: str(d.procStart),
    jobId: str(d.jobId),
    parkedJobId: str(d.parkedJobId),
  };
}

export interface FilterOptions {
  isAlive: (rec: SessionRecord) => boolean;
  showHelpers: boolean;
  /** When set, keep only sessions started in one of these folders or below. */
  scopeDirs?: string[];
}

function within(dir: string, cwd: string): boolean {
  const base = dir.replace(/\/+$/, "");
  return cwd === base || cwd.startsWith(base + "/");
}

export function filterSessions(records: SessionRecord[], opts: FilterOptions): SessionRecord[] {
  const newest = new Map<string, SessionRecord>();
  for (const r of records) {
    if (!opts.showHelpers && r.entrypoint?.startsWith("sdk-")) continue;
    if (opts.scopeDirs && !opts.scopeDirs.some((d) => within(d, r.cwd))) continue;
    if (!opts.isAlive(r)) continue;
    const seen = newest.get(r.sessionId);
    if (!seen || r.startedAt > seen.startedAt) newest.set(r.sessionId, r);
  }
  return [...newest.values()];
}

/**
 * Claude Code keeps idle background processes ready to take the next background job.
 * They have a session record but no job, and are not conversations.
 */
export function isSpare(rec: SessionRecord, jobExists: (jobId: string) => boolean): boolean {
  if (rec.kind !== "bg") return false;
  return !jobExists(rec.jobId ?? rec.sessionId.split("-")[0]);
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/**
 * True when the record's process is still the one that wrote it. Records are left behind
 * when a session crashes, and the pid can later be reused by an unrelated process.
 */
export function sameProcess(
  rec: SessionRecord,
  alive: (pid: number) => boolean,
  startTimeOf: (pid: number) => string | undefined,
): boolean {
  if (!alive(rec.pid)) return false;
  if (!rec.procStart) return true;
  const now = startTimeOf(rec.pid);
  return now === undefined || now === rec.procStart;
}

export async function readSessionRecords(sessionsDir: string): Promise<SessionRecord[]> {
  let names: string[];
  try {
    names = await fs.readdir(sessionsDir);
  } catch {
    return [];
  }
  const out: SessionRecord[] = [];
  await Promise.all(
    names
      .filter((n) => /^\d+\.json$/.test(n))
      .map(async (n) => {
        try {
          const r = parseSessionRecord(await fs.readFile(path.join(sessionsDir, n), "utf8"));
          if (r) out.push(r);
        } catch {
          /* file vanished between listing and reading */
        }
      }),
  );
  return out;
}
