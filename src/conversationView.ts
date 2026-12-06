import { blocks, Entry, entries } from "./subagents";
import { demoteHeadings, oneLine, toolSummary } from "./subagentView";

/**
 * A read-only preview of a conversation's transcript: each of your prompts, Claude's steps one
 * line each, and its reply. Used to look at a closed conversation (or peek at a running one)
 * without starting or attaching to anything.
 */

export interface ConversationViewContext {
  title: string;
  /** Status, folder, where it runs: one line under the title. */
  statusLine: string;
  formatTime: (ms: number) => string;
  /** Turns shown, newest last. */
  maxTurns?: number;
  /** Only the end of a long transcript was read. */
  partial?: boolean;
}

interface Step {
  kind: "tool" | "text" | "note";
  line: string;
  full?: string;
  id?: string;
  failed?: boolean;
}

interface Turn {
  heading: string;
  prompt?: string;
  steps: Step[];
}

const tag = (text: string, name: string): string | undefined => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();

export function renderConversation(text: string, ctx: ConversationViewContext): string {
  const time = (e: Entry): string => {
    const t = e.timestamp ? Date.parse(e.timestamp) : NaN;
    return Number.isNaN(t) ? "" : ctx.formatTime(t);
  };
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  const current = (): Turn => {
    if (!turn) turns.push((turn = { heading: "## Earlier in the conversation", steps: [] }));
    return turn;
  };
  const note = (e: Entry, line: string) => {
    const at = time(e);
    current().steps.push({ kind: "note", line: `${at ? `\`${at}\` ` : ""}${line}` });
  };

  for (const e of entries(text)) {
    if ((e.type !== "user" && e.type !== "assistant") || e.isMeta) continue;
    const bs = blocks(e);
    const at = time(e);
    const prefix = at ? `\`${at}\` ` : "";
    if (e.type === "assistant") {
      for (const b of bs) {
        if (b.type === "tool_use" && b.name) {
          const summary = toolSummary(b.name, b.input ?? {});
          current().steps.push({ kind: "tool", id: b.id, line: `${prefix}**${b.name}**${summary ? ` — ${summary}` : ""}` });
        } else if (b.type === "text" && b.text?.trim()) {
          current().steps.push({ kind: "text", line: `${prefix}💬 ${oneLine(b.text, 300)}`, full: b.text.trim() });
        }
      }
      continue;
    }
    // A user line: tool results, a prompt, or something Claude Code wrote in the user's place.
    if (bs.length && bs.every((b) => b.type === "tool_result")) {
      for (const b of bs) {
        const step = b.is_error && turn?.steps.find((s) => s.id && s.id === b.tool_use_id);
        if (step) step.failed = true;
      }
      continue;
    }
    if ((e as { isCompactSummary?: boolean }).isCompactSummary) {
      note(e, "🗜 Earlier conversation compacted");
      continue;
    }
    const body = bs
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text!)
      .join("\n\n")
      .trim();
    const images = bs.filter((b) => b.type === "image").length;
    if (body.startsWith("<command-name>") || body.startsWith("<command-message>")) {
      const name = tag(body, "command-name") ?? "/command";
      const args = tag(body, "command-args");
      turns.push((turn = { heading: `## ${oneLine(`${name}${args ? ` ${args}` : ""}`, 120)}${at ? ` · ${at}` : ""}`, steps: [] }));
    } else if (/^<(local-command-std(out|err)|bash-std(out|err))>/.test(body)) {
      continue;
    } else if (body.startsWith("<bash-input>")) {
      note(e, `$ ${oneLine(tag(body, "bash-input") ?? "", 200)}`);
    } else if (body.startsWith("<task-notification>")) {
      note(e, `🔔 ${oneLine(tag(body, "summary") ?? "Background task update", 200)}`);
    } else if (body.startsWith("[Request interrupted by user")) {
      note(e, "⏹ Interrupted");
    } else if (body || images) {
      const text = body.replace(/<pasted_content[^>]*>\n?/g, "").replace(/\n?<\/pasted_content>/g, "");
      const prompt = text + (images ? `${text ? "\n" : ""}[${images === 1 ? "image" : `${images} images`}]` : "");
      turns.push((turn = { heading: `## You${at ? ` · ${at}` : ""}`, prompt, steps: [] }));
    }
  }

  const max = ctx.maxTurns ?? 30;
  const shown = turns.slice(-max);
  const out: string[] = [`# ${oneLine(ctx.title, 200)}`, "", ctx.statusLine, ""];
  out.push("_Read-only preview. ▶ in this tab's title bar opens or resumes the conversation._", "");
  if (ctx.partial) out.push("_Showing the most recent part of a long transcript._", "");
  if (turns.length > shown.length) {
    const n = turns.length - shown.length;
    out.push(`_${n} earlier turn${n === 1 ? " isn't" : "s aren't"} shown._`, "");
  }
  if (!shown.length) out.push("_No messages yet._", "");
  for (const t of shown) {
    // The texts after the last step are Claude's reply; earlier ones were said along the way.
    let i = t.steps.length;
    while (i > 0 && t.steps[i - 1].kind === "text") i--;
    const reply = t.steps
      .slice(i)
      .map((s) => s.full)
      .join("\n\n");
    const steps = t.steps.slice(0, i);
    out.push(t.heading, "");
    if (t.prompt) out.push(t.prompt.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"), "");
    if (steps.length) out.push(steps.map((s) => `- ${s.line}${s.failed ? " ✗ failed" : ""}`).join("\n"), "");
    if (reply) out.push("**Claude:**", "", demoteHeadings(reply, 2), "");
  }
  return out.join("\n");
}
