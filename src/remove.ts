import * as fsp from "node:fs/promises";
import * as path from "node:path";

/**
 * Stopping and deleting conversations.
 *
 * Stop: a background session goes through `claude stop <short id>`; any other Claude process
 * is sent SIGTERM, on which Claude Code saves, removes its session record and exits, leaving its
 * terminal at the shell prompt. Either way the conversation can be resumed.
 *
 * Delete: Claude Code has no command to delete one conversation (`claude purge` removes a whole
 * project), so the plugin moves the session's own files into its trash, outside ~/.claude, with
 * a manifest of where each came from, so a delete can be undone.
 */

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

/** Where Claude Code keeps a session's own data, as far as it exists. */
export function sessionPaths(claudeDir: string, projectDirs: string[], id: string, exists: (p: string) => boolean): string[] {
  if (!isSessionId(id)) return [];
  const candidates = [
    ...projectDirs.flatMap((d) => [path.join(d, `${id}.jsonl`), path.join(d, id)]),
    path.join(claudeDir, "file-history", id),
    path.join(claudeDir, "session-env", id),
    path.join(claudeDir, "tasks", id),
  ];
  return candidates.filter(exists);
}

export interface JobInfo {
  /** The job folder's name: the short id `claude stop` / `claude rm` take. */
  short: string;
  sessionId?: string;
  resumeSessionId?: string;
}

/** Background jobs that run or resume any of these sessions. */
export function jobsFor(sessionIds: string[], jobs: JobInfo[]): string[] {
  const ids = new Set(sessionIds);
  return jobs.filter((j) => (j.sessionId && ids.has(j.sessionId)) || (j.resumeSessionId && ids.has(j.resumeSessionId))).map((j) => j.short);
}

export type StopAction = { kind: "job"; short: string } | { kind: "signal"; pid: number };

export function stopActions(procs: Array<{ pid: number; kind?: string; jobId?: string; sessionId: string }>): StopAction[] {
  return procs.map((p) => (p.kind === "bg" ? { kind: "job", short: p.jobId ?? p.sessionId.split("-")[0] } : { kind: "signal", pid: p.pid }));
}

// ---------- trash ----------

export interface TrashManifest {
  titles: string[];
  deletedAt: string;
  sessionIds: string[];
  items: Array<{ from: string; to: string }>;
}

export interface TrashEntry {
  dir: string;
  manifest: TrashManifest;
}

const exists = (p: string) =>
  fsp.lstat(p).then(
    () => true,
    () => false,
  );

/** Moves a file or folder, copying across file systems when a rename can't. */
async function move(from: string, to: string): Promise<void> {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try {
    await fsp.rename(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    await fsp.cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await fsp.rm(from, { recursive: true, force: true });
  }
}

export async function moveToTrash(trashRoot: string, titles: string[], sessionIds: string[], paths: string[], now = new Date()): Promise<TrashEntry> {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const base = `${stamp}-${(sessionIds[0] ?? "x").slice(0, 8)}`;
  let dir = path.join(trashRoot, base);
  for (let n = 2; await exists(dir); n++) dir = path.join(trashRoot, `${base}-${n}`);
  const manifest: TrashManifest = {
    titles,
    deletedAt: now.toISOString(),
    sessionIds,
    items: paths.map((from, i) => ({ from, to: path.join(dir, "files", `${i}-${path.basename(from)}`) })),
  };
  await fsp.mkdir(path.join(dir, "files"), { recursive: true });
  // The manifest goes first, so files moved before a crash can still be found and put back.
  await fsp.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  const moved: Array<{ from: string; to: string }> = [];
  try {
    for (const item of manifest.items) {
      await move(item.from, item.to);
      moved.push(item);
    }
  } catch (e) {
    for (const item of moved.reverse()) await move(item.to, item.from).catch(() => undefined);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
  return { dir, manifest };
}

/** Puts a trash entry's files back. Nothing that has reappeared at its old place is overwritten. */
export async function restoreFromTrash(dir: string): Promise<{ restored: string[]; skipped: string[] }> {
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, "manifest.json"), "utf8")) as TrashManifest;
  const restored: string[] = [];
  const skipped: string[] = [];
  for (const item of manifest.items) {
    if (!(await exists(item.to))) continue; // never moved, or already back
    if (await exists(item.from)) {
      skipped.push(item.from);
      continue;
    }
    await move(item.to, item.from);
    restored.push(item.from);
  }
  if (!skipped.length) await fsp.rm(dir, { recursive: true, force: true });
  return { restored, skipped };
}

export async function listTrash(trashRoot: string): Promise<TrashEntry[]> {
  let names: string[];
  try {
    names = await fsp.readdir(trashRoot);
  } catch {
    return [];
  }
  const out: TrashEntry[] = [];
  for (const n of names) {
    const dir = path.join(trashRoot, n);
    try {
      out.push({ dir, manifest: JSON.parse(await fsp.readFile(path.join(dir, "manifest.json"), "utf8")) });
    } catch {
      // not an entry
    }
  }
  return out.sort((a, b) => b.manifest.deletedAt.localeCompare(a.manifest.deletedAt));
}
