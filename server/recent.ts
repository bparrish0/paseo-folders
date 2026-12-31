import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RecentSession } from "../shared/contracts";
import { isAssistantSession, listAgents, startedByAssistant } from "./agents";
import type { Store } from "./store";

type PaseoApi = PluginHandlerContext["paseo"];

const DAY = 24 * 60 * 60 * 1000;

/**
 * Every conversation touched in the last `days` days, newest first: in folders or not, current or
 * earlier, forks, quick chats. Archived ones, Paseo's hidden helper sessions and the Assistant's own
 * are left out. So are chats the Assistant started, if the user chose that, until they are in a folder.
 */
export async function listRecent(store: Store, paseo: PaseoApi, days: number, showAssistantChats: boolean): Promise<{ sessions: RecentSession[]; days: number }> {
  const since = Date.now() - days * DAY;
  const sessions: RecentSession[] = [];
  for (const agent of await listAgents(paseo, false)) {
    if (agent.background || agent.internal || isAssistantSession(agent)) continue;
    const at = String(agent.updatedAt ?? "");
    const time = Date.parse(at);
    if (!Number.isFinite(time) || time < since) continue;
    const folder = store.byAgent(agent.id);
    if (agent.archivedAt || folder?.archivedAt) continue;
    if (!showAssistantChats && startedByAssistant(agent) && (!folder || folder.quick)) continue;
    const earlier = !!folder && folder.agentId !== agent.id;
    const own = agent.title?.trim() || null;
    sessions.push({
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      // A folder's current conversation goes by the folder's name, as in the tree.
      title: folder && !folder.quick && !earlier ? folder.name : own || folder?.name || agent.cwd.split(/[\\/]/).filter(Boolean).pop() || "Session",
      provider: agent.provider,
      archived: !!agent.archivedAt,
      folderId: folder?.id ?? null,
      earlier,
      fork: !!folder?.forkOf && !earlier,
      at,
    });
  }
  sessions.sort((a, b) => b.at.localeCompare(a.at));
  return { sessions, days };
}
