/**
 * How Claude Code sessions relate, as the sidebar shows them.
 *
 *   session id    One stretch of a conversation, with one transcript file
 *                 (~/.claude/projects/<folder>/<id>.jsonl).
 *   conversation  The session ids that are really one conversation. Claude Code gives a
 *                 conversation a new id when it is moved to the background and records
 *                 `continued-in` on the old one, so a conversation is a chain of ids.
 *   fork          A new conversation that starts as a copy of another. Its first
 *                 `derived-from` line names the session it was forked from.
 *   family        A master conversation (forked from nothing) and all its forks,
 *                 forks of forks included.
 */

export interface Links {
  /** Session this one was forked from. */
  forkParent?: string;
  /** The sessions that one descends from, nearest first: where the fork goes if its parent is gone. */
  earlierForkParents?: string[];
  /** Session this one was moved to (same conversation, new id). */
  continuedIn?: string;
  /** When the session's transcript was created, for ordering. */
  created?: number;
}

export interface Proc {
  sessionId: string;
  pid: number;
  startedAt: number;
  kind?: string;
  /** For a background session: its job's short id, which `claude stop` takes. */
  jobId?: string;
  /** The terminal is left showing Claude's background list after the conversation moved away. */
  parked: boolean;
  placeKey: string;
}

export interface Conversation {
  /** The first session id of the chain; stays the same as the conversation moves. */
  id: string;
  /** Session ids, oldest first. */
  members: string[];
  /** The newest session id. */
  currentId: string;
  /** The conversation this one was forked from. */
  parentId?: string;
  /** It was forked from a conversation that no longer exists (its transcript was deleted). */
  parentMissing?: true;
  /** Processes running this conversation, newest first. */
  running: Proc[];
  /** Terminals left behind on an older id. */
  parked: Proc[];
  live: boolean;
  created: number;
}

export interface Conversations {
  conversations: Map<string, Conversation>;
  /** Session id -> conversation id. */
  memberOf: Map<string, string>;
}

/**
 * `transcriptExists` says whether a session id still has a transcript anywhere; a parent with
 * none and no process is gone, and its forks are listed on their own. Without it, a parent named
 * by a fork is assumed to exist.
 */
export function buildConversations(links: Map<string, Links>, procs: Proc[], transcriptExists?: (id: string) => boolean): Conversations {
  // Every session id we know of: from transcripts, processes, and as named by links.
  const ids = new Set<string>(links.keys());
  for (const p of procs) ids.add(p.sessionId);
  for (const l of links.values()) {
    if (l.forkParent) ids.add(l.forkParent);
    for (const p of l.earlierForkParents ?? []) ids.add(p);
    if (l.continuedIn) ids.add(l.continuedIn);
  }

  // Chains: follow continued-in.
  const next = new Map<string, string>();
  const prev = new Map<string, string>();
  for (const [id, l] of links) {
    if (l.continuedIn && l.continuedIn !== id && !prev.has(l.continuedIn)) {
      next.set(id, l.continuedIn);
      prev.set(l.continuedIn, id);
    }
  }
  const memberOf = new Map<string, string>();
  const chains = new Map<string, string[]>();
  const walkFrom = (head: string) => {
    const members: string[] = [];
    for (let id: string | undefined = head; id && !memberOf.has(id); id = next.get(id)) {
      memberOf.set(id, head);
      members.push(id);
    }
    chains.set(head, members);
  };
  for (const id of ids) if (!prev.has(id)) walkFrom(id);
  for (const id of ids) if (!memberOf.has(id)) walkFrom(id); // a continued-in loop has no head

  const conversations = new Map<string, Conversation>();
  const procsBy = new Map<string, Proc[]>();
  for (const p of procs) {
    const list = procsBy.get(p.sessionId);
    if (list) list.push(p);
    else procsBy.set(p.sessionId, [p]);
  }
  for (const [head, members] of chains) {
    const all = members.flatMap((m, i) => (procsBy.get(m) ?? []).map((p) => ({ p, i })));
    // The newest id that has a non-parked process is where the conversation runs now.
    const runningIndex = Math.max(-1, ...all.filter((x) => !x.p.parked).map((x) => x.i));
    const running = all.filter((x) => !x.p.parked && x.i === runningIndex).map((x) => x.p);
    const parked = all.filter((x) => x.p.parked || x.i !== runningIndex).map((x) => x.p);
    running.sort((a, b) => b.startedAt - a.startedAt);
    const created = Math.min(
      ...members.map((m) => links.get(m)?.created ?? Number.MAX_SAFE_INTEGER),
      ...all.map((x) => x.p.startedAt || Number.MAX_SAFE_INTEGER),
    );
    conversations.set(head, {
      id: head,
      members,
      currentId: members[members.length - 1],
      running,
      parked,
      live: running.length > 0,
      created,
    });
  }

  // Fork parents, at conversation level. A link inside the same chain is a move, not a fork.
  // If the conversation a fork came from is gone, the nearest one further up that still exists
  // takes it.
  const exists = (c: Conversation) =>
    !transcriptExists || c.members.some((m) => links.has(m) || procsBy.has(m) || transcriptExists(m));
  for (const conv of conversations.values()) {
    for (const m of conv.members) {
      const l = links.get(m);
      const others = [l?.forkParent, ...(l?.earlierForkParents ?? [])]
        .map((p) => p && memberOf.get(p))
        .filter((pc): pc is string => !!pc && pc !== conv.id);
      if (!others.length) continue;
      const parent = others.find((pc) => exists(conversations.get(pc)!));
      if (parent) conv.parentId = parent;
      else conv.parentMissing = true;
      break;
    }
  }
  // Break parent loops.
  for (const conv of conversations.values()) {
    const seen = new Set<string>([conv.id]);
    for (let c = conv; c.parentId; c = conversations.get(c.parentId)!) {
      if (seen.has(c.parentId)) {
        c.parentId = undefined;
        break;
      }
      seen.add(c.parentId);
    }
  }
  return { conversations, memberOf };
}

export interface FamilyNode {
  conv: Conversation;
  forks: FamilyNode[];
}

const byOpenThenOldest = (a: FamilyNode, b: FamilyNode) =>
  Number(b.conv.live) - Number(a.conv.live) || a.conv.created - b.conv.created || a.conv.id.localeCompare(b.conv.id);

/** Master conversations whose family has anything open, each with its forks nested. */
export function families(c: Conversations): FamilyNode[] {
  const childrenOf = new Map<string, Conversation[]>();
  const masters: Conversation[] = [];
  for (const conv of c.conversations.values()) {
    if (!conv.parentId) masters.push(conv);
    else {
      const list = childrenOf.get(conv.parentId);
      if (list) list.push(conv);
      else childrenOf.set(conv.parentId, [conv]);
    }
  }
  const build = (conv: Conversation): FamilyNode => ({
    conv,
    forks: (childrenOf.get(conv.id) ?? []).map(build).sort(byOpenThenOldest),
  });
  const anyLive = (n: FamilyNode): boolean => n.conv.live || n.forks.some(anyLive);
  return masters.map(build).filter(anyLive).sort(byOpenThenOldest);
}

export function groupFamilies(masters: FamilyNode[], keyOf: (n: FamilyNode) => string): Array<{ key: string; masters: FamilyNode[] }> {
  const groups = new Map<string, FamilyNode[]>();
  for (const m of masters) {
    const k = keyOf(m);
    const list = groups.get(k);
    if (list) list.push(m);
    else groups.set(k, [m]);
  }
  return [...groups].map(([key, list]) => ({ key, masters: list }));
}

/** All conversations in a family, master first. */
export function flatten(n: FamilyNode): Conversation[] {
  return [n.conv, ...n.forks.flatMap(flatten)];
}

/** A node and everything beneath it, the node first. */
export function subtree<T>(node: T, kids: (t: T) => T[]): T[] {
  return [node, ...kids(node).flatMap((k) => subtree(k, kids))];
}

/**
 * Forks of `node`, at any depth, that are closed with nothing open beneath them: the top-most
 * such forks, so each comes with its own closed forks.
 */
export function closedForks<T>(node: T, kids: (t: T) => T[], live: (t: T) => boolean): T[] {
  const allClosed = (t: T): boolean => !live(t) && kids(t).every(allClosed);
  return kids(node).flatMap((k) => (allClosed(k) ? [k] : closedForks(k, kids, live)));
}
