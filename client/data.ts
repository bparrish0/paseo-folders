import { useRpc, useSubscription, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { AppState } from "react-native";
import { treeChanges, treeGet, unfiledList, type Defaults, type Folder, type Tree, type UnfiledSession } from "../shared/contracts";

export const TREE_KEY = ["paseo-folders", "tree"] as const;
export const UNFILED_KEY = ["paseo-folders", "unfiled"] as const;
export const RECENT_KEY = ["paseo-folders", "recent"] as const;
/** A device that was asleep or offline misses the daemon's change notices, so it also asks on a timer. */
const RECHECK_MS = 60_000;
const NO_INPUT = {};

/** The folder tree, kept current by the daemon's change stream. */
export function useTree(): { tree: Tree | null; error: string | null; refetch: () => void } {
  const get = useRpc(treeGet);
  const client = useQueryClient();
  const query = useQuery({ queryKey: TREE_KEY, queryFn: () => get({}), staleTime: 30_000, refetchInterval: RECHECK_MS });
  const refetch = useCallback(() => {
    void client.invalidateQueries({ queryKey: TREE_KEY });
    void client.invalidateQueries({ queryKey: UNFILED_KEY });
    void client.invalidateQueries({ queryKey: RECENT_KEY });
  }, [client]);
  useSubscription(treeChanges, NO_INPUT, refetch);
  // Coming back to the app, on a phone above all, is when the lists are most likely to be out of date.
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") refetch();
    });
    return () => listener.remove();
  }, [refetch]);
  return {
    tree: query.data ?? null,
    error: query.error ? (query.error as Error).message : null,
    refetch,
  };
}

export interface Index {
  byId: Map<string, Folder>;
  children: Map<string | null, Folder[]>;
  byWorkspace: Map<string, Folder>;
  byAgent: Map<string, Folder>;
  /** Every agent id a folder knows, including earlier conversations. */
  knownAgents: Set<string>;
}

export function indexTree(folders: readonly Folder[]): Index {
  const byId = new Map<string, Folder>();
  const children = new Map<string | null, Folder[]>();
  const byWorkspace = new Map<string, Folder>();
  const byAgent = new Map<string, Folder>();
  const knownAgents = new Set<string>();
  for (const folder of folders) {
    byId.set(folder.id, folder);
    if (folder.workspaceId && !folder.adopted) byWorkspace.set(folder.workspaceId, folder);
    if (folder.agentId) byAgent.set(folder.agentId, folder);
    // A quick chat is in no folder: it stays out of the tree, and its session is listed as unfiled.
    if (folder.quick) continue;
    const list = children.get(folder.parentId) ?? [];
    list.push(folder);
    children.set(folder.parentId, list);
    if (folder.agentId) knownAgents.add(folder.agentId);
    for (const entry of folder.earlier) knownAgents.add(entry.agentId);
  }
  for (const list of children.values()) list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  return { byId, children, byWorkspace, byAgent, knownAgents };
}

export function useIndex(tree: Tree | null): Index {
  return useMemo(() => indexTree(tree?.folders ?? []), [tree]);
}

export function pathOf(index: Index, id: string): Folder[] {
  const chain: Folder[] = [];
  const seen = new Set<string>();
  let current = index.byId.get(id);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current = current.parentId ? index.byId.get(current.parentId) : undefined;
  }
  return chain;
}

export function pathLabel(index: Index, id: string): string {
  return pathOf(index, id)
    .map((folder) => folder.name)
    .join(" › ");
}

export function isInside(index: Index, id: string, ancestorId: string): boolean {
  return pathOf(index, id).some((folder) => folder.id === ancestorId);
}

/** The defaults a new session in this folder starts with: its own, else the nearest ancestor's. */
export function resolveDefaults(index: Index, id: string): { defaults: Defaults | null; from: Folder | null } {
  const chain = pathOf(index, id);
  for (let at = chain.length - 1; at >= 0; at -= 1) {
    if (chain[at].defaults) return { defaults: chain[at].defaults, from: chain[at] };
  }
  return { defaults: null, from: null };
}

/**
 * Sessions that are in no folder, as the daemon lists them. Null until the first answer. The app's
 * own list can lack sessions started on another device, so the sidebar does not rely on it.
 */
export function useUnfiledSessions(): UnfiledSession[] | null {
  const list = useRpc(unfiledList);
  const query = useQuery({ queryKey: UNFILED_KEY, queryFn: () => list({}), staleTime: 10_000, refetchInterval: RECHECK_MS });
  return query.data?.sessions ?? null;
}

export function describeDefaults(defaults: Defaults | null): string {
  if (!defaults) return "Paseo's last-used agent";
  const parts = [defaults.model ?? defaults.provider];
  if (defaults.thinkingOptionId) parts.push(defaults.thinkingOptionId);
  if (defaults.modeId) parts.push(defaults.modeId);
  for (const [key, value] of Object.entries(defaults.options)) {
    if (typeof value === "string" || typeof value === "boolean") parts.push(`${key.replace(/_/g, " ")}: ${String(value)}`);
  }
  return parts.join(" · ");
}

// ---- which workspace is on screen ------------------------------------------------------------
// The composer item that applies folder defaults is not told its workspace, so the sidebar shares it.

let activeWorkspaceId: string | null = null;
let latestTree: Tree | null = null;
const activeListeners = new Set<() => void>();

export function setActive(workspaceId: string | null, tree: Tree | null): void {
  if (activeWorkspaceId === workspaceId && latestTree === tree) return;
  activeWorkspaceId = workspaceId;
  latestTree = tree;
  for (const listener of [...activeListeners]) listener();
}

export function subscribeActive(listener: () => void): () => void {
  activeListeners.add(listener);
  return () => activeListeners.delete(listener);
}

export function readActive(): { workspaceId: string | null; tree: Tree | null } {
  return { workspaceId: activeWorkspaceId, tree: latestTree };
}

// ---- workspace tabs --------------------------------------------------------------------------
// Components get a layout only for a workspace id fixed at render; the entry shares the general one.

let layoutSource: ((workspaceId: string) => PluginWorkspaceLayout) | null = null;

export function setLayoutSource(source: ((workspaceId: string) => PluginWorkspaceLayout) | null): void {
  layoutSource = source;
}

/** Puts a session's chat in its workspace's tabs. Works for an archived session, which opens read-only. */
export function showSessionTab(workspaceId: string, agentId: string): void {
  if (!layoutSource) throw new Error("Folders is still starting.");
  layoutSource(workspaceId).open({ panelId: "paseo/agent", params: { agentId } });
}
