import { useAgents, useWorkspaces } from "@getpaseo/plugin/client";
import { createContext, useMemo } from "react";
import { Text, View } from "react-native";
import type { Folder } from "../shared/contracts";
import type { Index } from "./data";
import type { Theme } from "./parts";

/**
 * What a session is waiting for, in the order the sidebar's dots rank it: a question for you,
 * then an error, then work in progress, then a result you have not looked at.
 */
export type Need = "waiting" | "error" | "working" | "review";
const ORDER: readonly Need[] = ["waiting", "error", "working", "review"];

/** The states that mean "look at me". Work in progress does not need you. */
export function needsYou(need: Need | undefined): boolean {
  return need === "waiting" || need === "error" || need === "review";
}

interface Snapshot {
  id: string;
  hostId: string;
  workspaceId: string;
  background: boolean;
  status: string;
  requiresAttention: boolean;
  attentionReason: string | null;
}

/** Every session on this host that wants something, by agent id. Updates as Paseo's state changes. */
export function useNeeds(hostId: string | null): ReadonlyMap<string, Need> {
  const mine = (agent: Snapshot) => !agent.background && (!hostId || agent.hostId === hostId);
  // A session asking a question or waiting for approval keeps running and raises no attention of its
  // own; only its workspace says "needs input". A running session in such a workspace is the one asking.
  const asking = useWorkspaces(useMemo(() => ({ where: (w: { hostId: string; indicator: string }) => w.indicator === "needs_input" && (!hostId || w.hostId === hostId) }), [hostId]));
  const askingKey = asking.map((ref) => ref.id).sort().join(",");
  const waiting = useAgents(
    useMemo(() => {
      const workspaces = new Set(askingKey ? askingKey.split(",") : []);
      return {
        where: (a: Snapshot) =>
          mine(a) && ((a.requiresAttention && a.attentionReason === "permission") || (workspaces.has(a.workspaceId) && (a.status === "running" || a.status === "initializing"))),
      };
    }, [hostId, askingKey]),
  );
  const error = useAgents(useMemo(() => ({ where: (a: Snapshot) => mine(a) && (a.status === "error" || (a.requiresAttention && a.attentionReason === "error")) }), [hostId]));
  const working = useAgents(useMemo(() => ({ where: (a: Snapshot) => mine(a) && (a.status === "running" || a.status === "initializing") }), [hostId]));
  const review = useAgents(useMemo(() => ({ where: (a: Snapshot) => mine(a) && a.requiresAttention && (a.attentionReason ?? "finished") === "finished" }), [hostId]));
  return useMemo(() => {
    const map = new Map<string, Need>();
    const lists: Record<Need, readonly { id: string }[]> = { waiting, error, working, review };
    for (const need of ORDER) for (const ref of lists[need]) if (!map.has(ref.id)) map.set(ref.id, need);
    return map;
  }, [waiting, error, working, review]);
}

/** The sidebar's needs, for the status dots drawn deep inside its rows. */
export const NeedsContext = createContext<ReadonlyMap<string, Need>>(new Map());

export type Counts = Readonly<Record<Need, number>>;
const NONE: Counts = { waiting: 0, error: 0, working: 0, review: 0 };

/** For each folder, the needs of the folders below it (not its own; its own dot shows that). */
export function useRollup(index: Index, needs: ReadonlyMap<string, Need>): ReadonlyMap<string, Counts> {
  return useMemo(() => {
    const below = new Map<string, Counts>();
    const walk = (folder: Folder): Counts => {
      const total: Record<Need, number> = { ...NONE };
      for (const child of index.children.get(folder.id) ?? []) {
        if (child.archivedAt) continue;
        const own = child.agentId ? needs.get(child.agentId) : undefined;
        if (own) total[own] += 1;
        const deeper = walk(child);
        for (const need of ORDER) total[need] += deeper[need];
      }
      below.set(folder.id, total);
      return total;
    };
    for (const top of index.children.get(null) ?? []) walk(top);
    return below;
  }, [index, needs]);
}

export function needColor(theme: Theme, need: Need): string {
  const c = theme.colors;
  return need === "waiting" ? c.statusWarning : need === "error" ? c.statusDanger : need === "working" ? c.accent : c.statusSuccess;
}

const WORDS: Record<Need, string> = { waiting: "waiting for you", error: "with an error", working: "working", review: "finished, not read" };

export function describeCounts(counts: Counts): string {
  return ORDER.filter((need) => counts[need] > 0)
    .map((need) => `${counts[need]} ${WORDS[need]}`)
    .join(", ");
}

/**
 * A status mark. Work in progress is a ring, everything else a filled dot: in some themes the
 * accent and the success colour are both green, and the two must not be confused.
 */
export function NeedDot({ theme, need, size = 6, label }: { theme: Theme; need: Need; size?: number; label?: string }) {
  const color = needColor(theme, need);
  return (
    <View
      accessibilityLabel={label}
      style={{ width: size, height: size, borderRadius: size / 2, ...(need === "working" ? { borderWidth: 1.5, borderColor: color } : { backgroundColor: color }) }}
    />
  );
}

/** The needs inside a collapsed folder: a coloured dot and a count for each kind there is. */
export function Rollup({ theme, counts }: { theme: Theme; counts: Counts }) {
  const shown = ORDER.filter((need) => counts[need] > 0);
  if (!shown.length) return null;
  return (
    <View accessibilityLabel={`Inside: ${describeCounts(counts)}`} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      {shown.map((need) => (
        <View key={need} style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          <NeedDot theme={theme} need={need} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"], userSelect: "none" }}>{counts[need]}</Text>
        </View>
      ))}
    </View>
  );
}
