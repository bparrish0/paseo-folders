import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { runPaseoJson } from "./cli";

type PaseoApi = PluginHandlerContext["paseo"];

/** The fields the session lists use, the same whichever way a session was found. */
export interface ListedAgent {
  id: string;
  title: string | null;
  provider: string;
  workspaceId: string | null;
  cwd: string;
  archivedAt: string | null;
  updatedAt: string | null;
  background: boolean;
  internal: boolean;
  labels: Record<string, unknown>;
}

interface CliAgent {
  id: string;
  name: string | null;
  provider: string;
  cwd: string;
  updatedAt: string | null;
  archivedAt: string | null;
  background: boolean;
  labels: Record<string, unknown> | null;
  workspaceId: string | null;
}

/**
 * Paseo 0.22 starts a chat that belongs to no project in a workspace of its own, and only shows those
 * to clients that say they understand them. The connection Paseo gives plugins does not say so, so the
 * plugin SDK never lists them. Paseo's own command line does, so its list fills the gap. Remove this
 * once the plugin SDK lists them too.
 */
let cliCache: { at: number; promise: Promise<CliAgent[]> } | null = null;
function cliAgents(): Promise<CliAgent[]> {
  if (cliCache && Date.now() - cliCache.at < 3_000) return cliCache.promise;
  const promise = runPaseoJson<CliAgent[]>(["agent", "ls", "--all", "--global"]).catch((error) => {
    console.error("[folders] could not list sessions through the Paseo command line", error);
    return [];
  });
  cliCache = { at: Date.now(), promise };
  return promise;
}

function fromCli(agent: CliAgent): ListedAgent {
  // The command line gives "provider/model" where the SDK gives the provider alone.
  return {
    id: agent.id,
    title: agent.name?.trim() || null,
    provider: agent.provider.split("/")[0],
    workspaceId: agent.workspaceId ?? null,
    cwd: agent.cwd,
    archivedAt: agent.archivedAt ?? null,
    updatedAt: agent.updatedAt ?? null,
    background: !!agent.background,
    internal: false,
    labels: agent.labels ?? {},
  };
}

type SdkAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

function fromSdk(agent: SdkAgent): ListedAgent {
  return {
    id: agent.id,
    title: agent.title ?? null,
    provider: agent.provider,
    workspaceId: agent.workspaceId ?? null,
    cwd: agent.cwd,
    archivedAt: agent.archivedAt ? String(agent.archivedAt) : null,
    updatedAt: agent.updatedAt ? String(agent.updatedAt) : null,
    background: !!agent.background,
    internal: !!agent.internal,
    labels: (agent.labels as Record<string, unknown> | undefined) ?? {},
  };
}

/** Every session the plugin SDK can see. The daemon hands them out 200 at a time. */
async function sdkAgents(paseo: PaseoApi, includeArchived: boolean): Promise<ListedAgent[]> {
  const agents: ListedAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ ...(includeArchived ? { filter: { includeArchived: true } } : {}), page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    agents.push(...page.entries.map(({ agent }) => fromSdk(agent)));
    cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return agents;
}

/** Every session the daemon has, archived ones too if asked, including the ones the plugin SDK hides. */
export async function listAgents(paseo: PaseoApi, includeArchived: boolean): Promise<ListedAgent[]> {
  const [agents, extra] = await Promise.all([sdkAgents(paseo, includeArchived), cliAgents()]);
  const seen = new Set(agents.map((agent) => agent.id));
  for (const agent of extra) {
    if (seen.has(agent.id) || (!includeArchived && agent.archivedAt)) continue;
    agents.push(fromCli(agent));
  }
  return agents;
}

/** The labels of the Assistant plugin (optional, separate): on its own hidden sessions, and on the chats it starts for the user. */
const ASSISTANT_ROLE = "paseo-assistant.role";
const ASSISTANT_STARTED = "paseo-assistant.started";

/** The Assistant itself and its helpers. They are reached from its own screen, so no list shows them. */
export const isAssistantSession = (agent: ListedAgent): boolean => !!agent.labels[ASSISTANT_ROLE];

/** An ordinary chat that the Assistant started because the user asked it to. */
export const startedByAssistant = (agent: ListedAgent): boolean => !!agent.labels[ASSISTANT_STARTED];

/** One session, by the plugin SDK or else through the command line. Null when neither knows it. */
export async function findAgent(paseo: PaseoApi, agentId: string): Promise<ListedAgent | null> {
  const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
  if (agent) return fromSdk(agent as SdkAgent);
  const found = (await cliAgents()).find((item) => item.id === agentId);
  return found ? fromCli(found) : null;
}
