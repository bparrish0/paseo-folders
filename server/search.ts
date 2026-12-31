import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { SearchHit } from "../shared/contracts";
import { listAgents } from "./agents";
import type { Store } from "./store";
import { readEntries } from "./transcript";

type PaseoApi = PluginHandlerContext["paseo"];

interface Message {
  role: "user" | "assistant";
  text: string;
  at: string;
}

interface Doc {
  /** The session's `updatedAt` when it was read. A different value means read it again. */
  stamp: string;
  messages: Message[];
}

const READ_AT_ONCE = 6;
const SNIPPETS = 3;
const BEFORE = 50;
const AFTER = 150;

/**
 * The text of every session's messages, kept in memory. Nothing is written to disk: reading a
 * session's timeline takes milliseconds, so the index is rebuilt after a restart on the first search.
 */
export class SearchIndex {
  private readonly docs = new Map<string, Doc>();
  private refreshing: Promise<SessionInfo[]> | null = null;

  /** Reads the sessions that are new or have changed since the last search. */
  private refresh(paseo: PaseoApi): Promise<SessionInfo[]> {
    this.refreshing ??= this.load(paseo).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async load(paseo: PaseoApi): Promise<SessionInfo[]> {
    const sessions: SessionInfo[] = (await listAgents(paseo, true)).map((agent) => ({
      id: agent.id,
      workspaceId: agent.workspaceId,
      title: agent.title ?? "",
      provider: agent.provider,
      archived: !!agent.archivedAt,
      stamp: agent.updatedAt ?? "",
    }));
    const known = new Set(sessions.map((session) => session.id));
    for (const id of [...this.docs.keys()]) if (!known.has(id)) this.docs.delete(id);

    const stale = sessions.filter((session) => this.docs.get(session.id)?.stamp !== session.stamp);
    let next = 0;
    const worker = async () => {
      while (next < stale.length) {
        const session = stale[next];
        next += 1;
        try {
          this.docs.set(session.id, { stamp: session.stamp, messages: await readMessages(paseo, session.id) });
        } catch (error) {
          // One unreadable session must not hide the rest. It is tried again on the next search.
          console.error(`[folders] search could not read session ${session.id}`, error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, stale.length) }, worker));
    return sessions;
  }

  async search(paseo: PaseoApi, store: Store, query: string, limit: number): Promise<{ terms: string[]; hits: SearchHit[]; more: number; sessions: number }> {
    const terms = parseTerms(query);
    if (terms.length === 0) return { terms, hits: [], more: 0, sessions: 0 };
    const sessions = await this.refresh(paseo);
    const patterns = terms.map((term) => new RegExp(escapeRegExp(term), "i"));

    const hits: SearchHit[] = [];
    for (const session of sessions) {
      const doc = this.docs.get(session.id);
      if (!doc) continue;
      const matching = doc.messages.filter((message) => patterns.every((pattern) => pattern.test(message.text)));
      if (matching.length === 0) continue;
      const folder = store.byAgent(session.id);
      const newest = matching[matching.length - 1];
      hits.push({
        agentId: session.id,
        workspaceId: session.workspaceId,
        title: folder && !folder.quick ? folder.name : session.title || folder?.name || "Session",
        provider: session.provider,
        archived: session.archived,
        folderId: folder?.id ?? null,
        earlier: !!folder && folder.agentId !== session.id,
        at: newest.at,
        count: matching.length,
        snippets: pickSnippets(matching, patterns[0]),
      });
    }
    hits.sort((a, b) => b.at.localeCompare(a.at));
    return { terms, hits: hits.slice(0, limit), more: Math.max(0, hits.length - limit), sessions: sessions.length };
  }
}

interface SessionInfo {
  id: string;
  workspaceId: string | null;
  title: string;
  provider: string;
  archived: boolean;
  stamp: string;
}

async function readMessages(paseo: PaseoApi, agentId: string): Promise<Message[]> {
  const messages: Message[] = [];
  let joinable = false;
  for (const { item, timestamp } of await readEntries(paseo, agentId)) {
    if (item.type === "user_message" && typeof item.text === "string") {
      messages.push({ role: "user", text: messages.length === 0 ? withoutForkCopy(item.text) : item.text, at: timestamp });
      joinable = false;
    } else if (item.type === "assistant_message" && typeof item.text === "string") {
      // Streaming can split one reply across consecutive rows.
      if (joinable) messages[messages.length - 1].text += item.text;
      else messages.push({ role: "assistant", text: item.text, at: timestamp });
      joinable = true;
    } else {
      joinable = false;
    }
  }
  return messages.filter((message) => message.text.trim());
}

/**
 * A fork's first message is a note written by Folders that names the original folder, then what
 * the user asked for, then a copy of the original conversation. Only what the user asked for is
 * theirs; searching the rest would list every fork for anything said in the original.
 */
function withoutForkCopy(text: string): string {
  if (!text.startsWith("This session is a fork of an earlier conversation")) return text;
  const starts = ["\n### User", "\n### Assistant", "\n### Tools the assistant used", "\n[The "].map((mark) => text.indexOf(mark)).filter((at) => at > 0);
  const head = starts.length ? text.slice(0, Math.min(...starts)) : text;
  const asked = head.split("\n\n").slice(1).join("\n\n").trim();
  return asked.startsWith("Reply with one short line confirming you have read it") ? "" : asked;
}

/** Words, and "quoted phrases" kept whole. A single character is too common to search for. */
export function parseTerms(query: string): string[] {
  const terms: string[] = [];
  for (const match of query.matchAll(/"([^"]+)"|(\S+)/g)) {
    const term = (match[1] ?? match[2] ?? "").replace(/"/g, "").trim();
    if (term.length >= 2 && !terms.some((known) => known.toLowerCase() === term.toLowerCase())) terms.push(term);
  }
  return terms.slice(0, 8);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Newest first, since the most recent mention is usually the one being looked for. Repeats are shown once. */
function pickSnippets(matching: readonly Message[], pattern: RegExp): SearchHit["snippets"] {
  const picked: SearchHit["snippets"] = [];
  for (let at = matching.length - 1; at >= 0 && picked.length < SNIPPETS; at -= 1) {
    const message = matching[at];
    const text = snippet(message.text, pattern);
    if (!picked.some((known) => known.role === message.role && known.text === text)) picked.push({ role: message.role, text, at: message.at });
  }
  return picked;
}

/** The text around the first place the pattern appears, on one line. */
function snippet(text: string, pattern: RegExp): string {
  const at = Math.max(0, text.search(pattern));
  const start = Math.max(0, at - BEFORE);
  const end = Math.min(text.length, at + AFTER);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}
