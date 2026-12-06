import * as fs from "node:fs";

/** Parent pid from the text of /proc/<pid>/stat. The process name may contain spaces and brackets. */
export function parsePpid(stat: string): number | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && fields.length >= 2 ? ppid : undefined;
}

/** Process start time (field 22) from the text of /proc/<pid>/stat. */
export function parseStartTime(stat: string): string | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  return stat.slice(close + 1).trim().split(/\s+/)[19];
}

export function readStartTime(pid: number): string | undefined {
  try {
    return parseStartTime(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

export function readPpid(pid: number): number | undefined {
  try {
    return parsePpid(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

/** Walks up from pid and returns the first ancestor (or pid itself) found in `owners`. */
export function findOwner(pid: number, owners: Set<number>, ppidOf: (pid: number) => number | undefined): number | undefined {
  const seen = new Set<number>();
  for (let p: number | undefined = pid; p !== undefined && p > 1 && !seen.has(p); p = ppidOf(p)) {
    if (owners.has(p)) return p;
    seen.add(p);
  }
  return undefined;
}
