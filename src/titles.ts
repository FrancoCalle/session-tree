import * as fs from "node:fs/promises";

/** Latest custom title in the text, else latest AI title. Tolerates cut-off lines. */
export function titleFromTranscript(text: string): string | undefined {
  let custom: string | undefined;
  let ai: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.startsWith('{"type":"custom-title"') && !line.startsWith('{"type":"ai-title"')) continue;
    try {
      const d = JSON.parse(line);
      if (d.type === "custom-title" && typeof d.customTitle === "string" && d.customTitle) custom = d.customTitle;
      if (d.type === "ai-title" && typeof d.aiTitle === "string" && d.aiTitle) ai = d.aiTitle;
    } catch {
      /* partial line */
    }
  }
  return custom ?? ai;
}

export function displayName(
  rec: { sessionId: string; name?: string; nameSource?: string },
  transcriptTitle: string | undefined,
): string {
  if (rec.name && rec.nameSource !== "derived") return rec.name;
  return transcriptTitle ?? rec.name ?? rec.sessionId.slice(0, 8);
}

const TAIL_BYTES = 256 * 1024;

/** Transcript titles, read again only when a file's size or time changes. */
export class TitleReader {
  private cache = new Map<string, { stamp: string; title: string | undefined }>();
  /** Files read so far. */
  reads = 0;

  async read(file: string): Promise<string | undefined> {
    const st = await fs.stat(file).catch(() => undefined);
    if (!st) {
      this.cache.delete(file);
      return undefined;
    }
    const stamp = `${st.size}:${st.mtimeMs}`;
    const hit = this.cache.get(file);
    if (hit?.stamp === stamp) return hit.title;
    this.reads++;
    const title = await readTranscriptTitle(file);
    this.cache.set(file, { stamp, title });
    return title;
  }

  /** Forgets files not in the list, so the cache doesn't grow forever. */
  keepOnly(files: Iterable<string>): void {
    const keep = new Set(files);
    for (const f of this.cache.keys()) if (!keep.has(f)) this.cache.delete(f);
  }
}

/** Title from the end of a transcript file; undefined if unreadable or untitled. */
export async function readTranscriptTitle(file: string): Promise<string | undefined> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(file, "r");
    const { size } = await fh.stat();
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return titleFromTranscript(buf.toString("utf8"));
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}
