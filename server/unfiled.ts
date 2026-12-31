import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { UnfiledSession } from "../shared/contracts";
import { isAssistantSession, listAgents, startedByAssistant } from "./agents";
import type { Store } from "./store";

type PaseoApi = PluginHandlerContext["paseo"];

/** Paseo's own label on a session that another session started. */
const PARENT_LABEL = "paseo.parent-agent-id";

/**
 * Sessions that are in no folder: quick chats, and sessions started outside Folders. Asked of the
 * daemon, so every device lists the same ones whether or not its app has loaded them yet.
 */
export async function listUnfiled(store: Store, paseo: PaseoApi, showAssistantChats: boolean): Promise<UnfiledSession[]> {
  const filed = new Set<string>();
  for (const folder of Object.values(store.state.folders)) {
    if (folder.quick) continue;
    if (folder.agentId) filed.add(folder.agentId);
    for (const entry of folder.earlier) filed.add(entry.agentId);
  }
  const sessions: UnfiledSession[] = [];
  for (const agent of await listAgents(paseo, false)) {
    // A session another session started is that one's helper, not a conversation of its own.
    const parent = agent.labels[PARENT_LABEL];
    // "closed" is not left out: Paseo closes a session that sits idle and reopens it when you write in it.
    if (agent.archivedAt || agent.background || agent.internal || (typeof parent === "string" && parent.trim()) || filed.has(agent.id)) continue;
    if (isAssistantSession(agent) || (!showAssistantChats && startedByAssistant(agent))) continue;
    sessions.push({
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      title: agent.title,
      provider: agent.provider,
      cwd: agent.cwd,
      at: agent.updatedAt ?? null,
    });
  }
  return sessions.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
}
