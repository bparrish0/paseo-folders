import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { PinnedItem } from "../shared/contracts";
import { listAgents } from "./agents";
import type { Store } from "./store";

type PaseoApi = PluginHandlerContext["paseo"];

export async function setPin(store: Store, input: { kind: "folder" | "agent"; id: string; pinned: boolean }): Promise<{ pinned: boolean }> {
  if (input.kind === "folder") store.get(input.id);
  await store.mutate((state) => {
    const list = input.kind === "folder" ? state.pins.folders : state.pins.agents;
    const rest = list.filter((id) => id !== input.id);
    const next = input.pinned ? [...rest, input.id] : rest;
    if (input.kind === "folder") state.pins.folders = next;
    else state.pins.agents = next;
    const key = `${input.kind}:${input.id}`;
    // An arranged list keeps its order; a new pin joins it at the bottom.
    if (state.pins.order) state.pins.order = [...state.pins.order.filter((item) => item !== key), ...(input.pinned ? [key] : [])];
  });
  return { pinned: input.pinned };
}

/** Drops pins that point at nothing any more, such as a deleted quick chat. */
export async function forgetPin(store: Store, input: { folderId?: string; agentId?: string | null }): Promise<void> {
  const { folders, agents } = store.state.pins;
  if (!folders.includes(input.folderId ?? "") && !agents.includes(input.agentId ?? "")) return;
  await store.mutate((state) => {
    state.pins.folders = state.pins.folders.filter((id) => id !== input.folderId);
    state.pins.agents = state.pins.agents.filter((id) => id !== input.agentId);
    if (state.pins.order) state.pins.order = state.pins.order.filter((key) => key !== `folder:${input.folderId}` && key !== `agent:${input.agentId}`);
  });
}

export async function setPinOrder(store: Store, keys: string[] | null): Promise<{ arranged: boolean }> {
  await store.mutate((state) => {
    if (!keys) {
      state.pins.order = null;
      return;
    }
    const pinned = new Set([...state.pins.folders.map((id) => `folder:${id}`), ...state.pins.agents.map((id) => `agent:${id}`)]);
    const seen = new Set<string>();
    const order = keys.filter((key) => pinned.has(key) && !seen.has(key) && seen.add(key));
    // Anything pinned meanwhile on another device stays, at the bottom.
    for (const key of state.pins.order ?? []) if (pinned.has(key) && !seen.has(key) && seen.add(key)) order.push(key);
    for (const key of pinned) if (!seen.has(key)) order.push(key);
    state.pins.order = order;
  });
  return { arranged: !!keys };
}

const byName = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** Everything pinned, in the order arranged or else A to Z by the name shown, so the list never moves on its own. */
export async function listPins(store: Store, paseo: PaseoApi): Promise<{ items: PinnedItem[]; arranged: boolean }> {
  const { folders, agents } = store.state.pins;
  const wanted = new Set([...agents, ...folders.map((id) => store.state.folders[id]?.agentId).filter((id): id is string => !!id)]);
  const sessions = new Map<string, { title: string | null; provider: string; workspaceId: string | null; archived: boolean; cwd: string }>();
  if (wanted.size) {
    for (const agent of await listAgents(paseo, true)) {
      if (!wanted.has(agent.id)) continue;
      sessions.set(agent.id, { title: agent.title?.trim() || null, provider: agent.provider, workspaceId: agent.workspaceId ?? null, archived: !!agent.archivedAt, cwd: agent.cwd });
    }
  }
  const items: PinnedItem[] = [];
  for (const id of folders) {
    const folder = store.state.folders[id];
    if (!folder) continue;
    const session = folder.agentId ? sessions.get(folder.agentId) : undefined;
    items.push({
      kind: "folder",
      id,
      title: folder.quick ? session?.title || folder.name : folder.name,
      provider: session?.provider ?? folder.defaults?.provider ?? null,
      agentId: folder.agentId,
      workspaceId: folder.workspaceId,
      folderId: folder.id,
      archived: !!folder.archivedAt,
      earlier: false,
      fork: !!folder.forkOf,
    });
  }
  for (const id of agents) {
    const session = sessions.get(id);
    if (!session) continue;
    const folder = store.byAgent(id);
    const earlier = !!folder && folder.agentId !== id;
    items.push({
      kind: "agent",
      id,
      title: folder && !folder.quick && !earlier ? folder.name : session.title || folder?.name || session.cwd.split(/[\\/]/).filter(Boolean).pop() || "Session",
      provider: session.provider,
      agentId: id,
      workspaceId: session.workspaceId,
      folderId: folder?.id ?? null,
      archived: session.archived,
      earlier,
      fork: !!folder?.forkOf && !earlier,
    });
  }
  items.sort((a, b) => byName.compare(a.title, b.title) || a.id.localeCompare(b.id));
  const order = store.state.pins.order;
  if (!order) return { items, arranged: false };
  const place = new Map(order.map((key, at) => [key, at]));
  const at = (item: PinnedItem) => place.get(`${item.kind}:${item.id}`) ?? Number.MAX_SAFE_INTEGER;
  // Stable sort: anything not in the order yet stays A to Z after the arranged ones.
  items.sort((a, b) => at(a) - at(b));
  return { items, arranged: true };
}
