/**
 * "Switch Conversation…": every conversation in the sidebar as one searchable list, like
 * Claude Code's agents view but grouped the way the sidebar is, with forks labelled.
 */

export interface SwitchConv {
  id: string;
  title: string;
  /** Title of the conversation it was forked from; none for a master. */
  parentTitle?: string;
  live: boolean;
  /** Claude Code's status for a live conversation: idle, busy or shell. */
  status?: string;
  /** Where it runs, as the sidebar says it. */
  where: string;
}

export interface SwitchGroup {
  label: string;
  /** In sidebar order: each master followed by its forks. */
  convs: SwitchConv[];
}

export type SwitchItem =
  | { kind: "separator"; label: string }
  | { kind: "conv"; id: string; label: string; description: string; detail: string };

export function statusLabel(status: string | undefined): string {
  switch (status) {
    case "idle":
      return "waiting for you";
    case "busy":
      return "working";
    case "shell":
      return "running a command";
    default:
      return "open";
  }
}

function icon(c: SwitchConv): string {
  if (!c.live) return "$(history)";
  return c.status === "busy" || c.status === "shell" ? "$(loading~spin)" : "$(circle-filled)";
}

export function switcherItems(groups: SwitchGroup[]): SwitchItem[] {
  const items: SwitchItem[] = [];
  for (const g of groups) {
    if (!g.convs.length) continue;
    items.push({ kind: "separator", label: g.label });
    for (const c of g.convs) {
      items.push({
        kind: "conv",
        id: c.id,
        label: `${icon(c)} ${c.title}`,
        description: c.parentTitle ? `fork of ${c.parentTitle}` : "",
        detail: c.live ? [statusLabel(c.status), c.where].filter(Boolean).join(" · ") : "closed · opening it resumes it",
      });
    }
  }
  return items;
}
