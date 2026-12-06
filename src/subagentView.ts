import { Block, blocks, entries, Entry, HANDBACK, SubagentMeta, SubagentStatus, typeLabel } from "./subagents";

/**
 * A sub-agent's transcript as a short read-only document: the task it was given, one line per
 * step, and the report it handed back.
 */

export interface ViewContext {
  conversationTitle: string;
  status: SubagentStatus;
  formatTime: (ms: number) => string;
}

const MAX_SUMMARY = 140;
const MAX_NOTE = 300;

export function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** What a tool call was used on, in one short line. */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const str = (k: string): string | undefined => (typeof input[k] === "string" && (input[k] as string).trim() ? (input[k] as string) : undefined);
  let s: string | undefined;
  switch (name) {
    case "Bash":
      s = str("description") ?? str("command")?.trim().split("\n")[0];
      break;
    case "Read":
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      s = str("file_path") ?? str("notebook_path");
      break;
    case "Grep":
    case "Glob":
      s = str("pattern") && (str("path") ? `${str("pattern")} in ${str("path")}` : str("pattern"));
      break;
    case "WebFetch":
      s = str("url");
      break;
    case "WebSearch":
      s = str("query");
      break;
    case "Agent":
    case "Task":
      s = str("description") ?? str("subagent_type");
      break;
  }
  s ??= Object.values(input).find((v): v is string => typeof v === "string" && !!v.trim());
  return oneLine(s ?? "", MAX_SUMMARY);
}

/** Moves markdown headings down by `levels`, leaving code blocks alone. */
export function demoteHeadings(md: string, levels = 1): string {
  let inCode = false;
  return md
    .split("\n")
    .map((l) => {
      if (/^\s*(```|~~~)/.test(l)) inCode = !inCode;
      const m = !inCode && /^(#{1,6}) /.exec(l);
      return m ? "#".repeat(Math.min(6, m[1].length + levels)) + l.slice(m[1].length) : l;
    })
    .join("\n");
}

const STATUS_WORDS: Record<SubagentStatus, string> = {
  running: "running",
  quiet: "running (no activity for a while)",
  done: "done",
  stopped: "stopped by you",
  unfinished: "didn't finish",
};

const textOf = (bs: Block[]): string =>
  bs
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n\n")
    .trim();

const isInstruction = (e: Entry): boolean => {
  if (e.type !== "user" || e.isMeta) return false;
  const bs = blocks(e);
  return bs.length > 0 && !bs.every((b) => b.type === "tool_result") && !!textOf(bs);
};

export function renderSubagent(text: string, meta: SubagentMeta, ctx: ViewContext): string {
  const all = entries(text).filter((e) => e.type === "user" || e.type === "assistant");
  const time = (e: Entry | undefined): string => {
    const t = e?.timestamp ? Date.parse(e.timestamp) : NaN;
    return Number.isNaN(t) ? "" : ctx.formatTime(t);
  };

  // The task. A fork worker's transcript starts with a copy of the conversation it came from;
  // its own work starts after the call that started it.
  let start = -1;
  let task = "";
  if (meta.toolUseId) {
    start = all.findIndex((e) => e.type === "assistant" && blocks(e).some((b) => b.type === "tool_use" && b.id === meta.toolUseId));
    if (start >= 0) {
      const spawn = blocks(all[start]).find((b) => b.id === meta.toolUseId)!;
      task = typeof spawn.input?.prompt === "string" ? spawn.input.prompt : "";
    }
  }
  if (start < 0) {
    start = all.findIndex(isInstruction);
    if (start >= 0) task = textOf(blocks(all[start]));
  }
  const own = all.slice(start + 1);

  // The report: what it handed back, or (older versions) the replies after its last tool use.
  let report: string | undefined;
  let reportFrom = own.length;
  for (const e of own) {
    for (const b of blocks(e)) {
      if (e.type === "assistant" && b.type === "tool_use" && b.name === HANDBACK && typeof b.input?.message === "string") report = b.input.message;
    }
  }
  if (report === undefined && ctx.status === "done") {
    let i = own.length;
    while (i > 0 && own[i - 1].type === "assistant" && !blocks(own[i - 1]).some((b) => b.type === "tool_use")) i--;
    const finalText = own
      .slice(i)
      .map((e) => textOf(blocks(e)))
      .filter(Boolean)
      .join("\n\n");
    if (finalText) {
      report = finalText;
      reportFrom = i;
    }
  }

  // Steps.
  interface Step {
    line: string;
    id?: string;
    failed?: boolean;
  }
  const steps: Step[] = [];
  own.forEach((e, i) => {
    const at = time(e);
    const prefix = at ? `\`${at}\` ` : "";
    const bs = blocks(e);
    if (e.type === "assistant") {
      for (const b of bs) {
        if (b.type === "tool_use" && b.name && b.name !== HANDBACK) {
          const summary = toolSummary(b.name, b.input ?? {});
          steps.push({ line: `${prefix}**${b.name}**${summary ? ` — ${summary}` : ""}`, id: b.id });
        } else if (b.type === "text" && i < reportFrom && b.text?.trim()) {
          steps.push({ line: `${prefix}💬 ${oneLine(b.text, MAX_NOTE)}` });
        }
      }
    } else if (!e.isMeta) {
      for (const b of bs) {
        if (b.type === "tool_result" && b.is_error) {
          const step = steps.find((s) => s.id && s.id === b.tool_use_id);
          if (step) step.failed = true;
        }
      }
      if (isInstruction(e)) steps.push({ line: `${prefix}📨 ${oneLine(textOf(bs), MAX_NOTE)}` });
    }
  });

  const begun = time(all[start] ?? all[0]);
  const model = meta.model && meta.model !== "inherit" ? ` · model ${meta.model}` : "";
  const out: string[] = [];
  out.push(`# ${oneLine(meta.description || "Sub-agent", 200)}`, "");
  out.push(
    `${typeLabel(meta.agentType)} sub-agent of **${ctx.conversationTitle}** · ${STATUS_WORDS[ctx.status]}${begun ? ` · started ${begun}` : ""}${model}`,
    "",
  );
  out.push("_Read-only. A sub-agent works for the conversation that started it and reports back to it; it can't be talked to from here._", "");
  out.push("## Task", "");
  out.push(
    task
      ? task
          .trim()
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">"))
          .join("\n")
      : "_Not recorded._",
    "",
  );
  out.push(`## Steps (${steps.length})`, "");
  out.push(steps.length ? steps.map((s) => `- ${s.line}${s.failed ? " ✗ failed" : ""}`).join("\n") : "_None yet._", "");
  out.push("## Report", "");
  if (report !== undefined) out.push(demoteHeadings(report.trim()));
  else if (ctx.status === "running" || ctx.status === "quiet") out.push("_Still working…_");
  else if (ctx.status === "done") out.push("_It finished without a written report._");
  else out.push("_No report: it stopped before finishing._");
  return out.join("\n") + "\n";
}
