import {
  useAgent,
  useAgents,
  usePaseo,
  useRpc,
  useSettings,
  useWorkspaces,
  type AgentRef,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PanResponder, Pressable, Text, View, type GestureResponderEvent, type ScrollView as NativeScrollView } from "react-native";
import { folderArchive, folderMove, folderUnarchive, pinList, pinOrder, pinSet, recentList, searchText, type Folder, type PinnedItem, type RecentSession, type SearchHit, type Tree, type UnfiledSession } from "../shared/contracts";
import { deviceSettings } from "../shared/settings";
import { RECENT_KEY, TREE_KEY, UNFILED_KEY, isInside, pathLabel, pathOf, setActive, showSessionTab, useIndex, useTree, useUnfiledSessions, type Index } from "./data";
import { Dialogs, type DialogState } from "./dialogs";
import { listenEscape } from "./web";
import { NeedDot, NeedsContext, Rollup, needsYou, useNeeds, useRollup, type Counts, type Need } from "./needs";
import { Body, Button, type Theme } from "./parts";

const ROW = 32;
const ROOMY_ROW = 42;
const UNFILED_PAGE = 25;

interface ViewPrefs {
  collapsed: string[];
  showArchived: boolean;
  unfiledCollapsed: boolean;
  needsMe: boolean;
  recent: boolean;
  pinned: boolean;
}
const NO_PREFS: ViewPrefs = { collapsed: [], showArchived: false, unfiledCollapsed: false, needsMe: false, recent: false, pinned: false };
const PINS_KEY = ["paseo-folders", "pins"] as const;

/** View choices that stay on this device. Changes show at once and save in the background. */
function usePrefs(): [ViewPrefs, (patch: Partial<ViewPrefs>) => void] {
  const settings = useSettings(deviceSettings);
  const [local, setLocal] = useState<ViewPrefs | null>(null);
  const saved = settings.status === "ready" ? settings.values : null;
  const current = local ?? saved ?? NO_PREFS;
  const latest = useRef({ settings, current });
  latest.current = { settings, current };
  const change = useCallback((patch: Partial<ViewPrefs>) => {
    const next = { ...latest.current.current, ...patch };
    setLocal(next);
    const state = latest.current.settings;
    if (state.status === "ready") void state.save(next, state.revision);
  }, []);
  return [current, change];
}

function makeRef<Kind extends "workspace" | "agent">(kind: Kind, hostId: string, id: string) {
  return { kind, hostId, id, key: JSON.stringify([hostId, id]) } as Kind extends "workspace" ? WorkspaceRef : AgentRef;
}

/** The host this installation runs on, so sessions of other hosts stay out of the list. */
function useHostId(tree: Tree | null, workspaces: readonly WorkspaceRef[]): string | null {
  const paseo = usePaseo();
  const query = useQuery({
    queryKey: ["paseo-folders", "host"],
    queryFn: async () => (await paseo.hosts.list()).self.serverId,
    staleTime: Infinity,
    retry: false,
  });
  const fromTree = useMemo(() => {
    const owned = new Set((tree?.folders ?? []).map((folder) => folder.workspaceId));
    return workspaces.find((ref) => owned.has(ref.id))?.hostId ?? null;
  }, [tree, workspaces]);
  return query.data ?? fromTree ?? (workspaces.length && workspaces.every((ref) => ref.hostId === workspaces[0].hostId) ? workspaces[0].hostId : null);
}

interface Visible {
  folder: Folder;
  depth: number;
  hasChildren: boolean;
  open: boolean;
}

function visibleRows(index: Index, collapsed: ReadonlySet<string>, showArchived: boolean): Visible[] {
  const rows: Visible[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of index.children.get(parentId) ?? []) {
      if (folder.archivedAt && !showArchived) continue;
      const children = (index.children.get(folder.id) ?? []).filter((child) => showArchived || !child.archivedAt);
      const open = !collapsed.has(folder.id);
      rows.push({ folder, depth, hasChildren: children.length > 0, open });
      if (open) walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

/**
 * The folders whose conversation wants you (a question, an error, a result not yet read), as a flat
 * list in tree order: no folders above them, no arrows. Archived folders are left out.
 */
/** Whether a search is under way; typing more letters into it does not count as a new view. */
function needleKey(search: string): boolean {
  return search.trim().length > 0;
}

function needRows(index: Index, needs: ReadonlyMap<string, Need>, keepId: string | null | undefined): Visible[] {
  // The item opened from this list stays in it after opening clears its mark, so it does not vanish while you read it.
  const wanted = (folder: Folder): boolean => !folder.archivedAt && (folder.id === keepId || needsYou(folder.agentId ? needs.get(folder.agentId) : undefined));
  const rows: Visible[] = [];
  const walk = (parentId: string | null) => {
    for (const folder of index.children.get(parentId) ?? []) {
      if (folder.archivedAt) continue;
      if (wanted(folder)) rows.push({ folder, depth: 0, hasChildren: false, open: false });
      walk(folder.id);
    }
  };
  walk(null);
  return rows;
}

type Drop = { kind: "into"; id: string | null } | { kind: "before"; id: string };

/** A session's mark, from the same reading as the counts and the "needs me" view, so they always agree. */
function StatusDot({ theme, agent }: { theme: Theme; agent: AgentRef }) {
  const need = useContext(NeedsContext).get(agent.id);
  if (!need) return null;
  const label = need === "waiting" ? "Needs your answer" : need === "working" ? "Working" : need === "review" ? "Finished" : "Error";
  return <NeedDot theme={theme} need={need} size={7} label={label} />;
}

function SessionMark({ theme, agent }: { theme: Theme; agent: AgentRef }) {
  const provider = useAgent(agent, (snapshot) => snapshot.provider);
  if (!provider) return null;
  return <ProviderIcon provider={provider} size={13} color={theme.colors.foregroundMuted} />;
}

// ---- right-click and long-press menus --------------------------------------------------------

interface MenuItem {
  id: string;
  label: string;
  icon: string;
  danger?: boolean;
  onPress(): void;
}

interface MenuState {
  x: number;
  y: number;
  title: string;
  items: MenuItem[];
  /** Where the sidebar sits in the window, to place the menu inside it. */
  frame: { left: number; top: number; width: number; height: number };
}

interface RightClickEvent {
  nativeEvent: { pageX: number; pageY: number };
  preventDefault(): void;
  stopPropagation(): void;
}

/**
 * A row's menu opens on a right-click (web, both desktop apps) or a long press (everywhere).
 * Spread `target` on the row's View: React Native's types don't have `onContextMenu`, but React
 * Native Web and Paseo GPUI both send it. GPUI views are not DOM nodes, so a DOM listener would
 * never fire there. Phones never send it.
 */
function useRowMenu(onMenu: ((x: number, y: number) => void) | undefined) {
  const latest = useRef(onMenu);
  latest.current = onMenu;
  const onContextMenu = useCallback((event: RightClickEvent) => {
    event.preventDefault();
    event.stopPropagation();
    latest.current?.(event.nativeEvent.pageX, event.nativeEvent.pageY);
  }, []);
  const onLongPress = useCallback((event: GestureResponderEvent) => latest.current?.(event.nativeEvent.pageX, event.nativeEvent.pageY), []);
  return { target: { onContextMenu }, onLongPress: onMenu ? onLongPress : undefined };
}

const MENU_WIDTH = 220;
const MENU_ITEM = 32;

function ContextMenu({ theme, menu, onClose }: { theme: Theme; menu: MenuState; onClose(): void }) {
  const c = theme.colors;
  useEffect(() => listenEscape(onClose), [onClose]);
  const { frame } = menu;
  const height = menu.items.length * MENU_ITEM + 34;
  const left = Math.max(4, Math.min(menu.x - frame.left, frame.width - MENU_WIDTH - 4));
  const below = menu.y - frame.top;
  const top = below + height > frame.height - 4 ? Math.max(4, below - height) : below;
  return (
    <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 50 }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close the menu" onPress={onClose} style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }} />
      <View
        accessibilityRole="menu"
        style={{
          position: "absolute",
          left,
          top,
          width: MENU_WIDTH,
          paddingVertical: 4,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          shadowColor: "#000",
          shadowOpacity: 0.25,
          shadowRadius: 14,
          shadowOffset: { width: 0, height: 6 },
          elevation: 8,
        }}
      >
        <Text numberOfLines={1} style={{ paddingHorizontal: 10, paddingTop: 4, paddingBottom: 6, color: c.foregroundMuted, fontSize: 11, userSelect: "none" }}>
          {menu.title}
        </Text>
        {menu.items.map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="menuitem"
            accessibilityLabel={item.label}
            onPress={() => {
              onClose();
              item.onPress();
            }}
            style={(state) => {
              const { pressed, hovered } = state as { pressed: boolean; hovered?: boolean };
              return { height: MENU_ITEM, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 10, marginHorizontal: 4, borderRadius: 5, backgroundColor: pressed || hovered ? c.surface2 : "transparent" };
            }}
          >
            <Icon name={item.icon} size={14} color={item.danger ? c.statusDanger : c.foregroundMuted} />
            <Text numberOfLines={1} style={{ flex: 1, color: item.danger ? c.statusDanger : c.foreground, fontSize: 13, userSelect: "none" }}>
              {item.label}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function FolderRow({
  theme,
  row,
  agent,
  active,
  drop,
  dragging,
  subtitle,
  roomy,
  onOpen,
  onToggle,
  onMenu,
  onAdd,
  rollup,
  onContextMenu,
}: {
  theme: Theme;
  row: Visible;
  /** Opens the row's right-click menu at a window position. */
  onContextMenu?(x: number, y: number): void;
  /** What the folders inside want, shown while this one is closed. */
  rollup?: Counts;
  /** The folder's live session, when this client knows it. */
  agent: AgentRef | undefined;
  active: boolean;
  drop: "into" | "before" | null;
  dragging: boolean;
  subtitle?: string;
  /** Taller rows and larger type for fingers. */
  roomy: boolean;
  onOpen(): void;
  onToggle(): void;
  onMenu(): void;
  /** Start a subfolder here. Left out where a subfolder cannot be made. */
  onAdd?(): void;
}) {
  const c = theme.colors;
  const { folder, depth, hasChildren, open } = row;
  const height = roomy ? ROOMY_ROW : ROW;
  const menu = useRowMenu(onContextMenu);
  return (
    <View
      {...menu.target}
      style={{
        height: subtitle ? height + 14 : height,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 6 + depth * 14,
        paddingRight: 4,
        borderRadius: 6,
        backgroundColor: drop === "into" ? c.surface2 : active ? c.surface2 : "transparent",
        borderTopWidth: 2,
        borderTopColor: drop === "before" ? c.accent : "transparent",
        borderWidth: drop === "into" ? 1 : 0,
        borderColor: drop === "into" ? c.accent : "transparent",
        opacity: dragging ? 0.4 : folder.archivedAt ? 0.55 : 1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={hasChildren ? `${open ? "Collapse" : "Expand"} ${folder.name}` : undefined}
        disabled={!hasChildren}
        onPress={onToggle}
        hitSlop={6}
        style={{ width: roomy ? 24 : 18, height, alignItems: "center", justifyContent: "center" }}
      >
        {hasChildren ? <Icon name={open ? "ChevronDown" : "ChevronRight"} size={13} color={c.foregroundMuted} /> : null}
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open ${folder.name}`}
        accessibilityState={{ selected: active }}
        onPress={onOpen}
        onLongPress={menu.onLongPress}
        style={{ flex: 1, height: "100%", flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}
      >
        <Icon name={folder.archivedAt ? "Archive" : folder.forkOf ? "GitFork" : folder.adopted ? "MessageSquare" : hasChildren && open ? "FolderOpen" : "Folder"} size={14} color={active ? c.foreground : c.foregroundMuted} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: roomy ? 15 : 13, fontWeight: active ? "600" : "400", userSelect: "none" }}>
            {folder.name}
          </Text>
          {subtitle ? (
            <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, userSelect: "none" }}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {rollup && hasChildren && !open ? <Rollup theme={theme} counts={rollup} /> : null}
        {agent ? <StatusDot theme={theme} agent={agent} /> : null}
        {agent ? <SessionMark theme={theme} agent={agent} /> : null}
      </Pressable>
      {onAdd ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`New subfolder in ${folder.name}`}
          onPress={onAdd}
          hitSlop={roomy ? 2 : 3}
          style={{ width: roomy ? 34 : 22, height, alignItems: "center", justifyContent: "center", marginLeft: 2 }}
        >
          <Icon name="Plus" size={roomy ? 18 : 14} color={c.foregroundMuted} />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Actions for ${folder.name}`}
        onPress={onMenu}
        hitSlop={4}
        style={{ width: roomy ? 34 : 24, height, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="Ellipsis" size={roomy ? 18 : 15} color={c.foregroundMuted} />
      </Pressable>
    </View>
  );
}

/** A session under Unfiled. `agent` is this app's live copy of it; `session` is what the daemon listed. */
interface UnfiledEntry {
  id: string;
  agent: AgentRef | null;
  session: UnfiledSession | null;
}

interface UnfiledRowProps {
  theme: Theme;
  entry: UnfiledEntry;
  fallback?: string;
  active: boolean;
  onOpen(): void;
  onAdopt(title: string): void;
  onDelete?(title: string): void;
  onContextMenu?(title: string, x: number, y: number): void;
}

function UnfiledRow(props: UnfiledRowProps) {
  const { agent, session } = props.entry;
  if (agent) return <LiveUnfiledRow {...props} agent={agent} />;
  // This app has not loaded the session, which happens when it was started on another device.
  return session ? <UnfiledRowView {...props} agent={null} provider={session.provider} rawTitle={session.title ?? ""} cwd={session.cwd} /> : null;
}

function LiveUnfiledRow(props: UnfiledRowProps & { agent: AgentRef }) {
  const info = useAgent(props.agent, (snapshot) => `${snapshot.provider}\n${snapshot.title ?? ""}\n${snapshot.cwd}`);
  const session = props.entry.session;
  if (!info) return session ? <UnfiledRowView {...props} agent={null} provider={session.provider} rawTitle={session.title ?? ""} cwd={session.cwd} /> : null;
  const [provider, rawTitle, cwd] = info.split("\n");
  return <UnfiledRowView {...props} provider={provider} rawTitle={rawTitle} cwd={cwd} />;
}

function UnfiledRowView({ theme, agent, provider, rawTitle, cwd, fallback, active, onOpen, onAdopt, onDelete, onContextMenu }: UnfiledRowProps & { agent: AgentRef | null; provider: string; rawTitle: string; cwd: string }) {
  const c = theme.colors;
  const title = rawTitle || fallback || cwd.split(/[\\/]/).filter(Boolean).pop() || "Session";
  const menu = useRowMenu(onContextMenu ? (x, y) => onContextMenu(title, x, y) : undefined);
  return (
    <View {...menu.target} style={{ height: ROW, flexDirection: "row", alignItems: "center", paddingLeft: 10, paddingRight: 4, borderRadius: 6, backgroundColor: active ? c.surface2 : "transparent" }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Open ${title}`} onPress={onOpen} onLongPress={menu.onLongPress} style={{ flex: 1, height: "100%", flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}>
        <ProviderIcon provider={provider} size={13} color={c.foregroundMuted} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 13, fontWeight: active ? "600" : "400" }}>
          {title}
        </Text>
        {agent ? <StatusDot theme={theme} agent={agent} /> : null}
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={`Put ${title} in a folder`} onPress={() => onAdopt(title)} hitSlop={4} style={{ width: 26, height: ROW, alignItems: "center", justifyContent: "center" }}>
        <Icon name="FolderInput" size={14} color={c.foregroundMuted} />
      </Pressable>
      {onDelete ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Delete ${title}`} onPress={() => onDelete(title)} hitSlop={4} style={{ width: 26, height: ROW, alignItems: "center", justifyContent: "center" }}>
          <Icon name="Trash2" size={14} color={c.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

function useDebounced<Value>(value: Value, ms: number): Value {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function shortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return `${MONTHS[date.getMonth()]} ${date.getDate()}${sameYear ? "" : `, ${date.getFullYear()}`}`;
}

/** Text with the searched words picked out. */
function Marked({ theme, text, terms, prefix }: { theme: Theme; text: string; terms: readonly string[]; prefix: string }) {
  const c = theme.colors;
  const parts = useMemo(() => {
    const words = terms.filter(Boolean).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return words.length ? text.split(new RegExp(`(${words.join("|")})`, "gi")) : [text];
  }, [text, terms]);
  return (
    <Text numberOfLines={3} style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
      <Text style={{ color: c.foreground }}>{prefix}</Text>
      {parts.map((part, at) =>
        // split() with a capture group puts the matches at the odd positions.
        at % 2 === 1 ? (
          <Text key={at} style={{ color: c.foreground, fontWeight: "700", backgroundColor: c.surface2 }}>
            {part}
          </Text>
        ) : (
          part
        ),
      )}
    </Text>
  );
}

function ConversationHit({ theme, hit, terms, where, active, onOpen, onContextMenu }: { theme: Theme; hit: SearchHit; terms: readonly string[]; where: string; active: boolean; onOpen(): void; onContextMenu?(x: number, y: number): void }) {
  const c = theme.colors;
  const menu = useRowMenu(onContextMenu);
  const shown = hit.snippets.slice(0, 2);
  const extra = hit.count > hit.snippets.length || hit.snippets.length > shown.length ? hit.count - shown.length : 0;
  return (
    <View {...menu.target} collapsable={false}>
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open the conversation ${hit.title}, ${hit.count} ${hit.count === 1 ? "match" : "matches"}`}
      onPress={onOpen}
      onLongPress={menu.onLongPress}
      style={{ paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6, gap: 4, backgroundColor: active ? c.surface2 : "transparent", opacity: hit.archived ? 0.75 : 1 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <ProviderIcon provider={hit.provider} size={13} color={c.foregroundMuted} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 13, fontWeight: "500" }}>
          {hit.title}
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{shortDate(hit.at)}</Text>
      </View>
      <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11 }}>
        {where}
      </Text>
      {shown.map((snippet, at) => (
        <Marked key={at} theme={theme} text={snippet.text} terms={terms} prefix={snippet.role === "user" ? "You: " : ""} />
      ))}
      {extra > 0 ? <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{extra === 1 ? "and 1 more message" : `and ${extra} more messages`}</Text> : null}
    </Pressable>
    </View>
  );
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** "Today", "Yesterday", then the weekday, then the date. */
function dayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Earlier";
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(date) === dayKey(today)) return "Today";
  if (dayKey(date) === dayKey(yesterday)) return "Yesterday";
  if (today.getTime() - date.getTime() < 6 * 24 * 60 * 60 * 1000) return WEEKDAYS[date.getDay()];
  return shortDate(iso);
}

function clockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hours = date.getHours();
  return `${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

function RecentRow({ theme, session, agent, where, active, onOpen, onContextMenu }: { theme: Theme; session: RecentSession; agent: AgentRef | undefined; where: string; active: boolean; onOpen(): void; onContextMenu?(x: number, y: number): void }) {
  const c = theme.colors;
  const menu = useRowMenu(onContextMenu);
  return (
    <View {...menu.target} collapsable={false}>
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${session.title}, ${where}, ${clockTime(session.at)}`}
      onPress={onOpen}
      onLongPress={menu.onLongPress}
      style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, gap: 2, backgroundColor: active ? c.surface2 : "transparent", opacity: session.archived ? 0.7 : 1 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <ProviderIcon provider={session.provider} size={13} color={c.foregroundMuted} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 13, fontWeight: active ? "600" : "400" }}>
          {session.title}
        </Text>
        {agent && !session.archived ? <StatusDot theme={theme} agent={agent} /> : null}
        <Text style={{ color: c.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>{clockTime(session.at)}</Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 20 }}>
        {session.archived ? <Icon name="Archive" size={10} color={c.foregroundMuted} /> : session.fork ? <Icon name="GitFork" size={10} color={c.foregroundMuted} /> : null}
        <Text numberOfLines={1} style={{ flex: 1, color: c.foregroundMuted, fontSize: 11 }}>
          {where}
        </Text>
      </View>
    </Pressable>
    </View>
  );
}

function PinnedRow({ theme, item, agent, where, active, onOpen, onContextMenu }: { theme: Theme; item: PinnedItem; agent: AgentRef | undefined; where: string; active: boolean; onOpen(): void; onContextMenu?(x: number, y: number): void }) {
  const c = theme.colors;
  const menu = useRowMenu(onContextMenu);
  const folderIcon = item.archived ? "Archive" : item.fork ? "GitFork" : "Folder";
  return (
    <View {...menu.target} collapsable={false}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open ${item.title}, ${where}`}
        onPress={onOpen}
        onLongPress={menu.onLongPress}
        style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, gap: 2, backgroundColor: active ? c.surface2 : "transparent", opacity: item.archived ? 0.7 : 1 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
          {item.kind === "folder" ? <Icon name={folderIcon} size={13} color={c.foregroundMuted} /> : item.provider ? <ProviderIcon provider={item.provider} size={13} color={c.foregroundMuted} /> : <Icon name="MessageSquare" size={13} color={c.foregroundMuted} />}
          <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 13, fontWeight: active ? "600" : "400" }}>
            {item.title}
          </Text>
          {agent && !item.archived ? <StatusDot theme={theme} agent={agent} /> : null}
        </View>
        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, paddingLeft: 20 }}>
          {where}
        </Text>
      </Pressable>
    </View>
  );
}

function SectionHeader({ theme, title, open, onToggle, trailing }: { theme: Theme; title: string; open: boolean; onToggle(): void; trailing?: ReactNode }) {
  const c = theme.colors;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", height: 28, paddingRight: 4 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${open ? "Collapse" : "Expand"} ${title}`} onPress={onToggle} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 8, height: "100%" }}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: 11, letterSpacing: 0.4, textTransform: "uppercase" }}>{title}</Text>
      </Pressable>
      {trailing}
    </View>
  );
}

export function FoldersSidebar({ theme, layout, active, navigation, dismiss }: PluginSidebarViewProps) {
  const c = theme.colors;
  const { tree, error } = useTree();
  const index = useIndex(tree);
  const [prefs, setPrefs] = usePrefs();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [search, setSearch] = useState("");
  const [showAllUnfiled, setShowAllUnfiled] = useState(false);
  const [pendingOpen, setPendingOpen] = useState<string | null>(null);
  const toast = useToast();
  const queryClient = useQueryClient();
  const move = useRpc(folderMove);

  const workspaces = useWorkspaces();
  const hostId = useHostId(tree, workspaces);
  const workspaceRefs = useMemo(() => new Map(workspaces.map((ref) => [ref.id, ref])), [workspaces]);

  const unfiledQuery = useMemo(
    () => ({
      // A closed session is one Paseo put to sleep, not one that is gone, so it stays listed.
      where: (agent: { id: string; hostId: string; background: boolean; parentAgentId: string | null }) =>
        !agent.background && !agent.parentAgentId && (!hostId || agent.hostId === hostId) && !index.knownAgents.has(agent.id),
      orderBy: ["lastActivityAt", "desc"] as const,
    }),
    [hostId, index],
  );
  const localUnfiled = useAgents(unfiledQuery);
  // Rows look sessions up by ref: a sidebar view spans hosts, so a bare id resolves to nothing here.
  const agents = useAgents();
  const agentRefs = useMemo(() => new Map(agents.filter((ref) => !hostId || ref.hostId === hostId).map((ref) => [ref.id, ref])), [agents, hostId]);
  const codexQuery = useMemo(() => ({ where: (agent: { provider: string }) => agent.provider === "codex" }), []);
  const codexAgents = useAgents(codexQuery);
  const codexIds = useMemo(() => new Set(codexAgents.map((ref) => ref.id)), [codexAgents]);

  // The daemon's list says which sessions are unfiled, so a session started on another device is
  // listed here too. This app's own copy, where it has one, supplies the live title and status.
  const listed = useUnfiledSessions();
  const localIds = localUnfiled.map((ref) => ref.id).join(",");
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: UNFILED_KEY });
  }, [localIds, queryClient]);
  const unfiled = useMemo<UnfiledEntry[]>(() => {
    // Nothing until the daemon answers: this app's own list cannot tell an archived session from a sleeping one.
    if (!listed) return [];
    return listed.filter((session) => !index.knownAgents.has(session.agentId)).map((session) => ({ id: session.agentId, agent: agentRefs.get(session.agentId) ?? null, session }));
  }, [listed, agentRefs, index]);

  const activeWorkspaceId = active.workspace?.id ?? null;
  const activeAgentId = active.agent?.id ?? null;
  const activeFolder = (activeAgentId ? index.byAgent.get(activeAgentId) : undefined) ?? (activeWorkspaceId ? index.byWorkspace.get(activeWorkspaceId) : undefined) ?? null;

  useEffect(() => {
    setActive(activeWorkspaceId, tree);
  }, [activeWorkspaceId, tree]);

  const openFolder = useCallback(
    (folderId: string, empty = false) => {
      const folder = index.byId.get(folderId);
      if (!folder) return setPendingOpen(folderId);
      const host = hostId ?? workspaces[0]?.hostId ?? null;
      const live = folder.agentId ? agentRefs.get(folder.agentId) : undefined;
      if (folder.adopted && live) {
        // An adopted session shares its workspace with others, so go to the session itself.
        navigation.openAgent(live);
      } else if (folder.workspaceId) {
        const ref = workspaceRefs.get(folder.workspaceId) ?? (host ? makeRef("workspace", host, folder.workspaceId) : null);
        if (!ref) return setPendingOpen(folderId);
        // An archived session is in no tab until asked for; Paseo then shows it read-only.
        if (folder.agentId && !live && !empty) {
          try {
            showSessionTab(folder.workspaceId, folder.agentId);
          } catch (failure) {
            toast.error(failure instanceof Error ? failure.message : String(failure));
          }
        }
        setActive(folder.workspaceId, tree);
        navigation.openWorkspace(ref);
      } else {
        return;
      }
      setPendingOpen(null);
      if (layout.compact) dismiss();
    },
    [index, hostId, workspaces, workspaceRefs, agentRefs, navigation, tree, layout.compact, dismiss, toast],
  );

  // A folder created a moment ago opens once this client has heard of it.
  useEffect(() => {
    if (pendingOpen && index.byId.has(pendingOpen)) openFolder(pendingOpen);
  }, [pendingOpen, index, openFolder]);

  /** One of a folder's earlier conversations. It is archived, so it opens read-only in the folder's tabs. */
  const openAgent = useCallback(
    (agentId: string) => {
      const folder = (tree?.folders ?? []).find((item) => item.agentId === agentId || item.earlier.some((entry) => entry.agentId === agentId));
      const host = hostId ?? workspaces[0]?.hostId ?? null;
      if (!folder?.workspaceId || !host) return toast.error("That conversation's folder is not on this host.");
      try {
        showSessionTab(folder.workspaceId, agentId);
      } catch (failure) {
        return toast.error(failure instanceof Error ? failure.message : String(failure));
      }
      navigation.openWorkspace(workspaceRefs.get(folder.workspaceId) ?? makeRef("workspace", host, folder.workspaceId));
      if (layout.compact) dismiss();
    },
    [tree, hostId, workspaces, workspaceRefs, navigation, layout.compact, dismiss, toast],
  );

  const openUnfiled = useCallback(
    (entry: UnfiledEntry) => {
      if (entry.agent) {
        navigation.openAgent(entry.agent);
      } else {
        // Not loaded on this device yet. Opening its workspace makes the app load it.
        const host = hostId ?? workspaces[0]?.hostId ?? null;
        const workspaceId = entry.session?.workspaceId ?? null;
        if (!host || !workspaceId) return toast.show("This device has not loaded that session yet. Open it once from Search.", { durationMs: 6000 });
        try {
          showSessionTab(workspaceId, entry.id);
        } catch {
          // The workspace is not loaded here either; it shows its tabs once it is.
        }
        navigation.openWorkspace(workspaceRefs.get(workspaceId) ?? makeRef("workspace", host, workspaceId));
      }
      if (layout.compact) dismiss();
    },
    [navigation, hostId, workspaces, workspaceRefs, layout.compact, dismiss, toast],
  );

  const openHit = useCallback(
    (hit: Pick<SearchHit, "agentId" | "workspaceId" | "title" | "folderId" | "earlier">) => {
      if (hit.folderId && !hit.earlier) return openFolder(hit.folderId);
      if (hit.folderId) return openAgent(hit.agentId);
      const live = agentRefs.get(hit.agentId);
      if (live) {
        navigation.openAgent(live);
      } else {
        // An archived session outside the tree: put it back in its workspace's tabs, read-only.
        const host = hostId ?? workspaces[0]?.hostId ?? null;
        const workspace = hit.workspaceId ? workspaceRefs.get(hit.workspaceId) : undefined;
        if (!hit.workspaceId || !workspace || !host) return toast.show(`"${hit.title}" is archived along with its workspace. Open it from History.`, { durationMs: 6000 });
        try {
          showSessionTab(hit.workspaceId, hit.agentId);
        } catch (failure) {
          return toast.error(failure instanceof Error ? failure.message : String(failure));
        }
        navigation.openWorkspace(workspace);
      }
      if (layout.compact) dismiss();
    },
    [openFolder, openAgent, agentRefs, hostId, workspaces, workspaceRefs, navigation, layout.compact, dismiss, toast],
  );

  const collapsed = useMemo(() => new Set(prefs.collapsed), [prefs.collapsed]);
  const toggle = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPrefs({ collapsed: [...next] });
  };

  const needs = useNeeds(hostId);
  const rollup = useRollup(index, needs);
  const showPinned = prefs.pinned;
  const showRecent = prefs.recent && !showPinned;
  const needsMe = prefs.needsMe && !showRecent && !showPinned;
  const pinListRpc = useRpc(pinList);
  const pinned = useQuery({
    // The tree's revision changes whenever something is pinned or unpinned, so the list follows at once.
    queryKey: [...PINS_KEY, tree?.revision ?? 0],
    queryFn: () => pinListRpc({}),
    enabled: showPinned,
    staleTime: 0,
    placeholderData: (previous) => previous,
    refetchInterval: showPinned ? 30_000 : false,
  });
  const pinnedFolders = useMemo(() => new Set(tree?.pins.folders ?? []), [tree]);
  const pinnedAgents = useMemo(() => new Set(tree?.pins.agents ?? []), [tree]);
  const recentRpc = useRpc(recentList);
  const recent = useQuery({
    queryKey: RECENT_KEY,
    queryFn: () => recentRpc({ days: 7 }),
    enabled: showRecent,
    staleTime: 0,
    refetchInterval: showRecent ? 20_000 : false,
  });
  const recentGroups = useMemo(() => {
    const groups: { day: string; sessions: RecentSession[] }[] = [];
    for (const session of recent.data?.sessions ?? []) {
      const day = dayLabel(session.at);
      const last = groups[groups.length - 1];
      if (last && last.day === day) last.sessions.push(session);
      else groups.push({ day, sessions: [session] });
    }
    return groups;
  }, [recent.data]);
  // What was opened from the Inbox stays listed while you read it, even once opening it clears its
  // mark, so it can still be pinned or acted on. It goes once you open something else or change the view.
  const [held, setHeld] = useState<{ folderId: string | null; agentId: string | null; reached: boolean } | null>(null);
  const keepId = needsMe ? held?.folderId : null;
  const rows = useMemo(() => (needsMe ? needRows(index, needs, keepId) : visibleRows(index, collapsed, prefs.showArchived)), [needsMe, index, needs, keepId, collapsed, prefs.showArchived]);
  useEffect(() => setHeld(null), [prefs.needsMe, prefs.recent, prefs.pinned, needleKey(search)]);
  useEffect(() => {
    setHeld((current) => {
      if (!current) return current;
      const onIt = (!!current.agentId && activeAgentId === current.agentId) || (!!current.folderId && activeFolder?.id === current.folderId);
      if (onIt) return current.reached ? current : { ...current, reached: true };
      // Released only after it was on screen once, so the moment before navigation lands does not count.
      return current.reached ? null : current;
    });
  }, [activeAgentId, activeWorkspaceId, activeFolder]);
  const wantingYou = useMemo(() => {
    let count = 0;
    // Quick chats are left out here: they are counted once, with the Unfiled rows below.
    for (const folder of tree?.folders ?? []) if (!folder.archivedAt && !folder.quick && folder.agentId && needsYou(needs.get(folder.agentId))) count += 1;
    return count;
  }, [tree, needs]);
  const archivedCount = useMemo(() => (tree?.folders ?? []).filter((folder) => folder.archivedAt).length, [tree]);

  const needle = search.trim().toLowerCase();
  const settledSearch = useDebounced(search.trim(), 300);
  const searchRpc = useRpc(searchText);
  const conversations = useQuery({
    queryKey: ["paseo-folders", "search", settledSearch],
    queryFn: () => searchRpc({ query: settledSearch, limit: 40 }),
    enabled: settledSearch.length >= 2,
    staleTime: 15_000,
    placeholderData: (previous) => previous,
  });
  const searchPending = !!needle && (settledSearch !== search.trim() || conversations.isFetching);
  const found = useMemo(() => {
    if (!needle || !tree) return [];
    return tree.folders
      .map((folder) => ({ folder, path: pathLabel(index, folder.id), above: folder.parentId ? pathLabel(index, folder.parentId) : "Top level" }))
      .filter(({ path }) => path.toLowerCase().includes(needle))
      .sort((a, b) => Number(!!a.folder.archivedAt) - Number(!!b.folder.archivedAt) || a.path.localeCompare(b.path))
      .slice(0, 80);
  }, [needle, tree, index]);

  // ---- right-click menus ----------------------------------------------------------------------

  const paseo = usePaseo();
  const archiveRpc = useRpc(folderArchive);
  const unarchiveRpc = useRpc(folderUnarchive);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const openMenu = useCallback((x: number, y: number, title: string, items: MenuItem[]) => {
    if (!items.length) return;
    frameRef.current?.measureInWindow((left, top, width, height) => setMenu({ x, y, title, items, frame: { left, top, width, height } }));
  }, []);

  const refreshLists = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: TREE_KEY }),
      queryClient.invalidateQueries({ queryKey: UNFILED_KEY }),
      queryClient.invalidateQueries({ queryKey: RECENT_KEY }),
      queryClient.invalidateQueries({ queryKey: PINS_KEY }),
    ]);
  }, [queryClient]);
  const failed = (failure: unknown) => toast.error(failure instanceof Error ? failure.message : String(failure));
  /** Takes sessions out of Recents at once, before the list is fetched again. */
  const dropFromRecent = (ids: readonly (string | null)[]) => {
    const gone = new Set(ids.filter(Boolean));
    queryClient.setQueryData<{ sessions: RecentSession[]; days: number }>(RECENT_KEY, (data) => (data ? { ...data, sessions: data.sessions.filter((session) => !gone.has(session.agentId)) } : data));
  };

  /** Brings a folder into view in the tree: leaves Recents and the filter, opens the folders above it, and flashes it. */
  const [reveal, setReveal] = useState<string | null>(null);
  const scrollRef = useRef<NativeScrollView>(null);
  const revealFolder = useCallback(
    (folderId: string) => {
      const chain = pathOf(index, folderId);
      const above = new Set(chain.filter((item) => item.id !== folderId).map((item) => item.id));
      setSearch("");
      setPrefs({
        recent: false,
        pinned: false,
        needsMe: false,
        collapsed: prefs.collapsed.filter((id) => !above.has(id)),
        ...(chain.some((item) => item.archivedAt) ? { showArchived: true } : {}),
      });
      setReveal(folderId);
    },
    [index, prefs.collapsed, setPrefs],
  );
  const scrolledFor = useRef<string | null>(null);
  useEffect(() => {
    if (!reveal) return;
    const timer = setTimeout(() => {
      setReveal(null);
      scrolledFor.current = null;
    }, 2500);
    return () => clearTimeout(timer);
  }, [reveal]);
  useEffect(() => {
    // Once the tree shows the folder (its parents just opened), scroll it into view, once.
    if (!reveal || scrolledFor.current === reveal) return;
    const at = rows.findIndex((row) => row.folder.id === reveal);
    if (at < 0) return;
    scrolledFor.current = reveal;
    scrollRef.current?.scrollTo({ y: Math.max(0, at * (layout.compact ? ROOMY_ROW : ROW) - 80), animated: true });
  }, [reveal, rows, layout.compact]);

  const pinRpc = useRpc(pinSet);
  const changePin = (changes: { kind: "folder" | "agent"; id: string }[], pin: boolean, name: string) =>
    void Promise.all(changes.map((change) => pinRpc({ ...change, pinned: pin })))
      .then(refreshLists)
      .then(() => toast.show(pin ? `Pinned "${name}"` : `Unpinned "${name}"`))
      .catch(failed);
  const pinItem = (pinnedNow: boolean, changes: { kind: "folder" | "agent"; id: string }[], name: string): MenuItem =>
    pinnedNow
      ? { id: "unpin", label: "Unpin", icon: "PinOff", onPress: () => changePin(changes, false, name) }
      : { id: "pin", label: "Pin", icon: "Pin", onPress: () => changePin(changes.slice(0, 1), true, name) };

  const folderItems = (folder: Folder, withReveal: boolean): MenuItem[] => {
    const items: MenuItem[] = [];
    if (withReveal) items.push({ id: "reveal", label: "Show in folder tree", icon: "ListTree", onPress: () => revealFolder(folder.id) });
    // A chat pinned while it was unfiled counts as this folder's pin once it is filed.
    const agentPinned = !!folder.agentId && pinnedAgents.has(folder.agentId);
    items.push(
      pinItem(pinnedFolders.has(folder.id) || agentPinned, [{ kind: "folder", id: folder.id }, ...(agentPinned && folder.agentId ? [{ kind: "agent" as const, id: folder.agentId }] : [])], folder.name),
    );
    if (!folder.archivedAt && folder.agentId) items.push({ id: "fork", label: "Fork…", icon: "GitFork", onPress: () => setDialog({ type: "new", parentId: folder.id, fork: true }) });
    items.push({ id: "rename", label: "Rename…", icon: "Pencil", onPress: () => setDialog({ type: "rename", folderId: folder.id, agentId: null, current: folder.name }) });
    if (!folder.archivedAt) items.push({ id: "move", label: "Move to…", icon: "FolderInput", onPress: () => setDialog({ type: "move", folderId: folder.id }) });
    items.push({ id: "settings", label: "Settings…", icon: "Settings2", onPress: () => setDialog({ type: "settings", folderId: folder.id }) });
    if (!folder.archivedAt && !folder.adopted && folder.agentId && codexIds.has(folder.agentId)) {
      items.push({ id: "context", label: "Context length…", icon: "Gauge", onPress: () => setDialog({ type: "context", folderId: folder.id, title: folder.name }) });
    }
    if (folder.archivedAt) {
      items.push({
        id: "restore",
        label: "Unarchive",
        icon: "ArchiveRestore",
        onPress: () =>
          void unarchiveRpc({ id: folder.id })
            .then(refreshLists)
            .then(() => toast.show(`"${folder.name}" is back in the tree.`))
            .catch(failed),
      });
    } else {
      items.push({
        id: "archive",
        label: "Archive",
        icon: "Archive",
        danger: true,
        onPress: () =>
          void archiveRpc({ id: folder.id, force: false })
            .then(async (result) => {
              if (result.busy.length) return setDialog({ type: "archive", folderId: folder.id, busy: result.busy });
              dropFromRecent([folder.agentId, ...folder.earlier.map((entry) => entry.agentId)]);
              await refreshLists();
              toast.show(`Archived "${folder.name}"`);
            })
            .catch(failed),
      });
    }
    return items;
  };

  /** A session's menu. A folder's current conversation gets the folder's menu. */
  const sessionItems = (session: { agentId: string; title: string; folderId: string | null; earlier: boolean; archived: boolean; provider?: string }, withReveal: boolean): MenuItem[] => {
    const folder = session.folderId ? index.byId.get(session.folderId) : undefined;
    if (folder && !folder.quick) {
      if (!session.earlier) return folderItems(folder, withReveal);
      return [
        ...(withReveal ? [{ id: "reveal", label: "Show in folder tree", icon: "ListTree", onPress: () => revealFolder(folder.id) }] : []),
        pinItem(pinnedAgents.has(session.agentId), [{ kind: "agent", id: session.agentId }], session.title),
        { id: "rename", label: "Rename…", icon: "Pencil", onPress: () => setDialog({ type: "rename", folderId: null, agentId: session.agentId, current: session.title }) },
      ];
    }
    const quick = folder?.quick ? folder : undefined;
    const items: MenuItem[] = [
      pinItem(pinnedAgents.has(session.agentId), [{ kind: "agent", id: session.agentId }], session.title),
      { id: "fork", label: "Fork…", icon: "GitFork", onPress: () => setDialog({ type: "new", parentId: null, fork: true, source: { agentId: session.agentId, title: session.title } }) },
      { id: "rename", label: "Rename…", icon: "Pencil", onPress: () => setDialog({ type: "rename", folderId: null, agentId: session.agentId, current: session.title }) },
    ];
    if (!session.archived) items.push({ id: "move", label: "Move to a folder…", icon: "FolderInput", onPress: () => setDialog({ type: "adopt", agentId: session.agentId, title: session.title }) });
    if (quick) items.push({ id: "settings", label: "Settings…", icon: "Settings2", onPress: () => setDialog({ type: "settings", folderId: quick.id }) });
    if (quick && !session.archived && !quick.adopted && quick.agentId === session.agentId && (session.provider === "codex" || codexIds.has(session.agentId))) {
      items.push({ id: "context", label: "Context length…", icon: "Gauge", onPress: () => setDialog({ type: "context", folderId: quick.id, title: session.title }) });
    }
    if (!session.archived) {
      items.push({
        id: "archive",
        label: "Archive",
        icon: "Archive",
        danger: true,
        onPress: () =>
          void paseo.agents
            .ref(session.agentId)
            .archive()
            .then(() => dropFromRecent([session.agentId]))
            .then(refreshLists)
            .then(() => toast.show(`Archived "${session.title}"`))
            .catch(failed),
      });
    }
    if (quick) items.push({ id: "delete", label: "Delete…", icon: "Trash2", danger: true, onPress: () => setDialog({ type: "delete-quick", folderId: quick.id, title: session.title }) });
    return items;
  };

  // ---- dragging a folder onto another -------------------------------------------------------

  const listRef = useRef<View>(null);
  const frameRef = useRef<View>(null);
  const [drag, setDrag] = useState<{ id: string; x: number; y: number; drop: Drop | null } | null>(null);
  const live = useRef({ rows, index, listTop: 0, frameLeft: 0, frameTop: 0, drag: drag as typeof drag });
  live.current.rows = rows;
  live.current.index = index;
  live.current.drag = drag;
  const canDrag = layout.platform === "web" && !layout.compact && !needle && !needsMe && !showRecent && !showPinned;

  const dropAt = (pageY: number, draggedId: string): Drop | null => {
    const { rows: list, index: tree_, listTop } = live.current;
    const offset = pageY - listTop;
    // Above the list is the bar that stands for the top level while a folder is being dragged.
    if (offset < 0) return { kind: "into", id: null };
    const at = Math.floor(offset / ROW);
    if (at >= list.length) return { kind: "into", id: null };
    const target = list[at].folder;
    if (target.archivedAt || isInside(tree_, target.id, draggedId)) return null;
    const within = offset - at * ROW;
    if (within < ROW * 0.28) return { kind: "before", id: target.id };
    return { kind: "into", id: target.id };
  };

  const finishDrag = async (draggedId: string, drop: Drop | null) => {
    if (!drop) return;
    const { index: tree_ } = live.current;
    const dragged = tree_.byId.get(draggedId);
    if (!dragged) return;
    try {
      if (drop.kind === "into") {
        if (dragged.parentId === drop.id) return;
        await move({ id: draggedId, parentId: drop.id, beforeId: null });
        if (drop.id && collapsed.has(drop.id)) toggle(drop.id);
      } else {
        const before = tree_.byId.get(drop.id);
        if (!before) return;
        await move({ id: draggedId, parentId: before.parentId, beforeId: before.id });
      }
      await queryClient.invalidateQueries({ queryKey: TREE_KEY });
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const finish = useRef(finishDrag);
  finish.current = finishDrag;
  const dropFor = useRef(dropAt);
  dropFor.current = dropAt;

  const responders = useRef(new Map<string, ReturnType<typeof PanResponder.create>>());
  const responderFor = (id: string) => {
    let responder = responders.current.get(id);
    if (!responder) {
      responder = PanResponder.create({
        onMoveShouldSetPanResponder: (_event, gesture) => Math.abs(gesture.dy) > 6 || Math.abs(gesture.dx) > 12,
        onPanResponderGrant: (event: GestureResponderEvent) => {
          const { pageX, pageY } = event.nativeEvent;
          frameRef.current?.measureInWindow((left, top) => {
            live.current.frameLeft = left;
            live.current.frameTop = top;
          });
          listRef.current?.measureInWindow((_left, top) => {
            live.current.listTop = top;
          });
          setDrag({ id, x: pageX, y: pageY, drop: null });
        },
        onPanResponderMove: (event: GestureResponderEvent) => {
          const { pageX, pageY } = event.nativeEvent;
          setDrag({ id, x: pageX, y: pageY, drop: dropFor.current(pageY, id) });
        },
        onPanResponderRelease: (event: GestureResponderEvent) => {
          const drop = dropFor.current(event.nativeEvent.pageY, id);
          setDrag(null);
          void finish.current(id, drop);
        },
        onPanResponderTerminate: () => setDrag(null),
        onPanResponderTerminationRequest: () => false,
      });
      responders.current.set(id, responder);
    }
    return responder;
  };

  // ---- arranging the pinned list ------------------------------------------------------------

  const pinOrderRpc = useRpc(pinOrder);
  const pinKey = (item: PinnedItem) => `${item.kind}:${item.id}`;
  // The order just chosen, shown until the daemon's list catches up, so a dropped row does not jump back.
  const [pinOverride, setPinOverride] = useState<string[] | null>(null);
  useEffect(() => setPinOverride(null), [pinned.data]);
  const pinnedItems = useMemo(() => {
    const items = pinned.data?.items ?? [];
    if (!pinOverride) return items;
    const place = new Map(pinOverride.map((key, at) => [key, at]));
    return [...items].sort((a, b) => (place.get(pinKey(a)) ?? 1e9) - (place.get(pinKey(b)) ?? 1e9));
  }, [pinned.data, pinOverride]);
  const movePin = (key: string, target: number) => {
    const keys = pinnedItems.map(pinKey);
    const from = keys.indexOf(key);
    if (from < 0) return;
    const to = Math.max(0, Math.min(keys.length - 1, target > from ? target - 1 : target));
    if (to === from) return;
    keys.splice(from, 1);
    keys.splice(to, 0, key);
    setPinOverride(keys);
    void pinOrderRpc({ keys }).then(refreshLists).catch(failed);
  };
  const sortPinsByName = () => {
    setPinOverride(null);
    void pinOrderRpc({ keys: null }).then(refreshLists).catch(failed);
  };

  const pinListRef = useRef<View>(null);
  const pinLayouts = useRef(new Map<string, { y: number; h: number }>());
  const [pinDrag, setPinDrag] = useState<{ key: string; target: number | null } | null>(null);
  const pinLive = useRef({ items: pinnedItems, listTop: 0 });
  pinLive.current.items = pinnedItems;
  const canArrangePins = layout.platform === "web" && !layout.compact && showPinned && !needle;
  const pinTargetAt = (pageY: number): number => {
    const { items, listTop } = pinLive.current;
    const offset = pageY - listTop;
    for (let at = 0; at < items.length; at += 1) {
      const box = pinLayouts.current.get(pinKey(items[at]));
      if (box && offset < box.y + box.h / 2) return at;
    }
    return items.length;
  };
  const pinTargetFor = useRef(pinTargetAt);
  pinTargetFor.current = pinTargetAt;
  const movePinRef = useRef(movePin);
  movePinRef.current = movePin;
  const pinResponders = useRef(new Map<string, ReturnType<typeof PanResponder.create>>());
  const pinResponderFor = (key: string) => {
    let responder = pinResponders.current.get(key);
    if (!responder) {
      responder = PanResponder.create({
        onMoveShouldSetPanResponder: (_event, gesture) => Math.abs(gesture.dy) > 6,
        onPanResponderGrant: () => {
          pinListRef.current?.measureInWindow((_left, top) => {
            pinLive.current.listTop = top;
          });
          setPinDrag({ key, target: null });
        },
        onPanResponderMove: (event: GestureResponderEvent) => setPinDrag({ key, target: pinTargetFor.current(event.nativeEvent.pageY) }),
        onPanResponderRelease: (event: GestureResponderEvent) => {
          const target = pinTargetFor.current(event.nativeEvent.pageY);
          setPinDrag(null);
          movePinRef.current(key, target);
        },
        onPanResponderTerminate: () => setPinDrag(null),
        onPanResponderTerminationRequest: () => false,
      });
      pinResponders.current.set(key, responder);
    }
    return responder;
  };
  const pinMoveItems = (key: string): MenuItem[] => {
    const at = pinnedItems.findIndex((item) => pinKey(item) === key);
    const items: MenuItem[] = [];
    if (at > 0) items.push({ id: "pin-up", label: "Move up", icon: "ArrowUp", onPress: () => movePin(key, at - 1) });
    if (at >= 0 && at < pinnedItems.length - 1) items.push({ id: "pin-down", label: "Move down", icon: "ArrowDown", onPress: () => movePin(key, at + 2) });
    return items;
  };

  // ---- render --------------------------------------------------------------------------------

  if (error) {
    return (
      <View style={{ flex: 1, padding: 14, gap: 10 }}>
        <Body theme={theme}>Folders could not load.</Body>
        <Body theme={theme} muted selectable>{error}</Body>
        <Body theme={theme} muted>Check the root folder in Settings › Plugins › Folders.</Body>
      </View>
    );
  }
  if (!tree) {
    return (
      <View style={{ flex: 1, padding: 14 }}>
        <Body theme={theme} muted>Loading folders…</Body>
      </View>
    );
  }

  const hits = needle.length >= 2 ? conversations.data?.hits ?? [] : [];
  const unfiledShown = needsMe ? unfiled.filter((entry) => needsYou(needs.get(entry.id)) || entry.id === held?.agentId) : unfiled;
  const shownUnfiled = showAllUnfiled || needsMe ? unfiledShown : unfiledShown.slice(0, UNFILED_PAGE);
  const wantingTotal = wantingYou + unfiled.filter((entry) => needsYou(needs.get(entry.id))).length;
  const draggedName = drag ? index.byId.get(drag.id)?.name ?? "" : "";
  const topLevelTarget = drag?.drop?.kind === "into" && drag.drop.id === null;

  return (
    <NeedsContext.Provider value={needs}>
    <View ref={frameRef} style={{ flex: 1, minHeight: 0 }}>
      {drag ? (
        <View style={{ paddingHorizontal: 8, paddingTop: 6, paddingBottom: 6 }}>
          <View style={{ height: 30, borderRadius: 7, borderWidth: 1, borderStyle: "dashed", borderColor: topLevelTarget ? c.accent : c.border, backgroundColor: topLevelTarget ? c.surface2 : "transparent", alignItems: "center", justifyContent: "center" }}>
            <Text style={{ color: topLevelTarget ? c.foreground : c.foregroundMuted, fontSize: 12 }}>Drop here for the top level</Text>
          </View>
        </View>
      ) : (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingTop: 6, paddingBottom: 6 }}>
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, height: 30, paddingHorizontal: 8, borderRadius: 7, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
          <Icon name="Search" size={13} color={c.foregroundMuted} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Search"
            placeholderTextColor={c.foregroundMuted}
            accessibilityLabel="Search folders and conversations"
            autoCapitalize="none"
            autoCorrect={false}
            style={{ flex: 1, color: c.foreground, fontSize: 13, paddingVertical: 0, minWidth: 0, outlineWidth: 0 }}
          />
          {search ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Clear the search" onPress={() => setSearch("")} hitSlop={6}>
              <Icon name="X" size={13} color={c.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={needsMe ? "Show every folder" : `Show only what needs me${wantingTotal ? `, ${wantingTotal}` : ""}`}
          accessibilityState={{ selected: needsMe }}
          onPress={() => setPrefs({ needsMe: !needsMe, recent: false, pinned: false })}
          style={{ minWidth: 30, height: 30, paddingHorizontal: wantingTotal ? 6 : 0, flexDirection: "row", gap: 4, alignItems: "center", justifyContent: "center", borderRadius: 7, borderWidth: 1, borderColor: needsMe ? c.accent : c.border, backgroundColor: needsMe ? c.surface2 : c.surface1 }}
        >
          <Icon name="Inbox" size={15} color={needsMe ? c.accent : c.foreground} />
          {wantingTotal ? <Text style={{ color: needsMe ? c.accent : c.foreground, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"], userSelect: "none" }}>{wantingTotal}</Text> : null}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={showRecent ? "Show the folders" : "Show the last seven days of conversations"}
          accessibilityState={{ selected: showRecent }}
          onPress={() => setPrefs({ recent: !showRecent, needsMe: false, pinned: false })}
          style={{ width: 30, height: 30, alignItems: "center", justifyContent: "center", borderRadius: 7, borderWidth: 1, borderColor: showRecent ? c.accent : c.border, backgroundColor: showRecent ? c.surface2 : c.surface1 }}
        >
          <Icon name="Clock" size={15} color={showRecent ? c.accent : c.foreground} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={showPinned ? "Show the folders" : "Show what is pinned"}
          accessibilityState={{ selected: showPinned }}
          onPress={() => setPrefs({ pinned: !showPinned, recent: false, needsMe: false })}
          style={{ width: 30, height: 30, alignItems: "center", justifyContent: "center", borderRadius: 7, borderWidth: 1, borderColor: showPinned ? c.accent : c.border, backgroundColor: showPinned ? c.surface2 : c.surface1 }}
        >
          <Icon name="Pin" size={15} color={showPinned ? c.accent : c.foreground} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New top-level folder"
          onPress={() => setDialog({ type: "new", parentId: null, fork: false })}
          style={{ width: 30, height: 30, alignItems: "center", justifyContent: "center", borderRadius: 7, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}
        >
          <Icon name="FolderPlus" size={15} color={c.foreground} />
        </Pressable>
      </View>
      )}

      <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 6, paddingBottom: 24 }} scrollEnabled={!drag && !pinDrag} keyboardShouldPersistTaps="handled">
        {needle ? (
          <View>
            {found.length ? <SearchLabel theme={theme}>Folders</SearchLabel> : null}
            {found.map(({ folder, above }) => (
              <FolderRow
                key={folder.id}
                theme={theme}
                row={{ folder, depth: 0, hasChildren: false, open: false }}
                agent={folder.agentId ? agentRefs.get(folder.agentId) : undefined}
                active={activeFolder?.id === folder.id}
                drop={null}
                dragging={false}
                roomy={layout.compact}
                subtitle={folder.archivedAt ? `Archived · ${above}` : above}
                onOpen={() => openFolder(folder.id)}
                onToggle={() => undefined}
                onMenu={() => setDialog({ type: "actions", folderId: folder.id })}
                onAdd={folder.archivedAt ? undefined : () => setDialog({ type: "new", parentId: folder.id, fork: false })}
                onContextMenu={(x, y) => openMenu(x, y, folder.name, folderItems(folder, true))}
              />
            ))}
            <SearchLabel theme={theme}>
              {searchPending ? "Conversations · searching…" : hits.length ? `Conversations · ${hits.length + (conversations.data?.more ?? 0)}` : "Conversations"}
            </SearchLabel>
            {needle.length < 2 ? (
              <SearchNote theme={theme}>Type at least two letters to search what was said.</SearchNote>
            ) : conversations.error ? (
              <SearchNote theme={theme}>The search failed: {conversations.error instanceof Error ? conversations.error.message : String(conversations.error)}</SearchNote>
            ) : hits.length === 0 && !searchPending ? (
              <SearchNote theme={theme}>
                No message has {(conversations.data?.terms.length ?? 1) > 1 ? "all of those words" : `“${search.trim()}”`} in it. Searched {conversations.data?.sessions ?? 0} conversations, archived ones included.
              </SearchNote>
            ) : null}
            {hits.map((hit) => (
              <ConversationHit
                key={hit.agentId}
                theme={theme}
                hit={hit}
                terms={conversations.data?.terms ?? []}
                where={whereLabel(index, hit)}
                active={activeAgentId === hit.agentId}
                onOpen={() => openHit(hit)}
                onContextMenu={(x, y) => openMenu(x, y, hit.title, sessionItems(hit, true))}
              />
            ))}
            {conversations.data?.more ? <SearchNote theme={theme}>{conversations.data.more} more conversations match. Add a word to narrow it down.</SearchNote> : null}
          </View>
        ) : showPinned ? (
          <View>
            {pinned.error ? (
              <SearchNote theme={theme}>Pinned could not be loaded: {pinned.error instanceof Error ? pinned.error.message : String(pinned.error)}</SearchNote>
            ) : !pinned.data ? (
              <SearchNote theme={theme}>Loading what is pinned…</SearchNote>
            ) : pinned.data.items.length === 0 ? (
              <SearchNote theme={theme}>Nothing is pinned yet. Right-click a folder or a conversation (press and hold on a phone) and choose Pin.</SearchNote>
            ) : null}
            <View ref={pinListRef} collapsable={false}>
            {pinnedItems.map((item, at) => {
              const key = pinKey(item);
              const fromAt = pinDrag ? pinnedItems.findIndex((entry) => pinKey(entry) === pinDrag.key) : -1;
              const lineHere = !!pinDrag && pinDrag.target === at && at !== fromAt && at !== fromAt + 1;
              const folder = item.kind === "folder" ? index.byId.get(item.id) : undefined;
              const where = folder ? (folder.quick ? "Not in a folder" : whereLabel(index, { folderId: folder.id, archived: !!folder.archivedAt, earlier: false })) : whereLabel(index, item);
              return (
                <View
                  key={key}
                  onLayout={(event) => pinLayouts.current.set(key, { y: event.nativeEvent.layout.y, h: event.nativeEvent.layout.height })}
                  style={{ opacity: pinDrag?.key === key ? 0.4 : 1 }}
                  {...(canArrangePins ? pinResponderFor(key).panHandlers : {})}
                >
                {lineHere ? <View style={{ position: "absolute", top: -1, left: 8, right: 8, height: 2, borderRadius: 1, backgroundColor: c.accent }} /> : null}
                <PinnedRow
                  theme={theme}
                  item={item}
                  agent={item.agentId ? agentRefs.get(item.agentId) : undefined}
                  where={where}
                  active={(!!item.agentId && activeAgentId === item.agentId) || (!item.earlier && !!item.folderId && activeFolder?.id === item.folderId)}
                  onOpen={() => (folder ? openFolder(folder.id) : item.agentId ? openHit({ agentId: item.agentId, workspaceId: item.workspaceId, title: item.title, folderId: item.folderId, earlier: item.earlier }) : undefined)}
                  onContextMenu={(x, y) =>
                    openMenu(x, y, item.title, [...pinMoveItems(key), ...(folder && !folder.quick ? folderItems(folder, true) : sessionItems({ agentId: item.agentId ?? item.id, title: item.title, folderId: item.folderId, earlier: item.earlier, archived: item.archived, provider: item.provider ?? undefined }, true))])
                  }
                />
                </View>
              );
            })}
            {pinDrag && pinDrag.target === pinnedItems.length && pinnedItems[pinnedItems.length - 1] && pinKey(pinnedItems[pinnedItems.length - 1]) !== pinDrag.key ? (
              <View style={{ height: 2, marginHorizontal: 8, borderRadius: 1, backgroundColor: c.accent }} />
            ) : null}
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Show the folders" onPress={() => setPrefs({ pinned: false })} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingLeft: 10, marginTop: 6 }}>
              <Icon name="ListTree" size={12} color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Pinned · Show folders</Text>
            </Pressable>
            {pinned.data?.arranged && pinnedItems.length > 1 ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Sort the pinned list A to Z" onPress={sortPinsByName} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 24, paddingLeft: 10 }}>
                <Icon name="ArrowDownAZ" size={12} color={c.foregroundMuted} />
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Sort A to Z</Text>
              </Pressable>
            ) : null}
          </View>
        ) : showRecent ? (
          <View>
            {recent.error ? (
              <SearchNote theme={theme}>Recents could not be loaded: {recent.error instanceof Error ? recent.error.message : String(recent.error)}</SearchNote>
            ) : !recent.data ? (
              <SearchNote theme={theme}>Loading the last seven days…</SearchNote>
            ) : recentGroups.length === 0 ? (
              <SearchNote theme={theme}>No conversation has changed in the last seven days.</SearchNote>
            ) : null}
            {recentGroups.map((group) => (
              <View key={group.day}>
                <SearchLabel theme={theme}>{group.day}</SearchLabel>
                {group.sessions.map((session) => (
                  <RecentRow
                    key={session.agentId}
                    theme={theme}
                    session={session}
                    agent={agentRefs.get(session.agentId)}
                    where={whereLabel(index, session)}
                    active={activeAgentId === session.agentId || (!session.earlier && !!session.folderId && activeFolder?.id === session.folderId)}
                    onOpen={() => openHit(session)}
                    onContextMenu={(x, y) => openMenu(x, y, session.title, sessionItems(session, true))}
                  />
                ))}
              </View>
            ))}
            <Pressable accessibilityRole="button" accessibilityLabel="Show the folders" onPress={() => setPrefs({ recent: false })} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingLeft: 10, marginTop: 6 }}>
              <Icon name="ListTree" size={12} color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Last 7 days · Show folders</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View ref={listRef} collapsable={false}>
              {rows.map((row) => (
                <View key={row.folder.id} {...(canDrag && !row.folder.archivedAt ? responderFor(row.folder.id).panHandlers : {})}>
                  <FolderRow
                    theme={theme}
                    row={row}
                    agent={row.folder.agentId ? agentRefs.get(row.folder.agentId) : undefined}
                    active={activeFolder?.id === row.folder.id || reveal === row.folder.id}
                    drop={drag?.drop && drag.drop.id === row.folder.id ? drag.drop.kind : null}
                    dragging={drag?.id === row.folder.id}
                    roomy={layout.compact}
                    onOpen={() => {
                      setHeld(needsMe ? { folderId: row.folder.id, agentId: row.folder.agentId, reached: false } : null);
                      openFolder(row.folder.id);
                    }}
                    onToggle={() => toggle(row.folder.id)}
                    onMenu={() => setDialog({ type: "actions", folderId: row.folder.id })}
                    onAdd={row.folder.archivedAt ? undefined : () => setDialog({ type: "new", parentId: row.folder.id, fork: false })}
                    rollup={rollup.get(row.folder.id)}
                    onContextMenu={(x, y) => openMenu(x, y, row.folder.name, folderItems(row.folder, false))}
                  />
                </View>
              ))}
            </View>

            {needsMe ? (
              <View style={{ paddingHorizontal: 10, paddingTop: rows.length || unfiledShown.length ? 8 : 10, gap: 8 }}>
                {rows.length === 0 && unfiledShown.length === 0 ? <Body theme={theme}>Nothing is waiting on you.</Body> : null}
                <Pressable accessibilityRole="button" accessibilityLabel="Show every folder" onPress={() => setPrefs({ needsMe: false })} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 24 }}>
                  <Icon name="ListTree" size={12} color={c.foregroundMuted} />
                  <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Only what needs you · Show all</Text>
                </Pressable>
              </View>
            ) : rows.length === 0 ? (
              <View style={{ padding: 10, gap: 10 }}>
                <Body theme={theme}>No folders yet.</Body>
                <Body theme={theme} muted>
                  Make one for each thing you work on, and folders inside those. Each folder holds one conversation. Everything is kept in {tree.root}.
                </Body>
                <Row>
                  <Button theme={theme} kind="primary" icon="FolderPlus" title="New folder" onPress={() => setDialog({ type: "new", parentId: null, fork: false })} />
                </Row>
              </View>
            ) : null}

            {archivedCount && !needsMe ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={prefs.showArchived ? "Hide archived folders" : "Show archived folders"}
                onPress={() => setPrefs({ showArchived: !prefs.showArchived })}
                style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingLeft: 10, marginTop: 6 }}
              >
                <Icon name={prefs.showArchived ? "EyeOff" : "Archive"} size={12} color={c.foregroundMuted} />
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{prefs.showArchived ? "Hide archived" : `Show archived (${archivedCount})`}</Text>
              </Pressable>
            ) : null}

            {unfiledShown.length ? (
              <View style={{ marginTop: 10 }}>
                <SectionHeader theme={theme} title={`Unfiled (${unfiledShown.length})`} open={!prefs.unfiledCollapsed} onToggle={() => setPrefs({ unfiledCollapsed: !prefs.unfiledCollapsed })} />
                {prefs.unfiledCollapsed ? null : (
                  <>
                    {shownUnfiled.map((entry) => (
                      <UnfiledRow
                        key={entry.id}
                        theme={theme}
                        entry={entry}
                        fallback={index.byAgent.get(entry.id)?.quick ? "Quick chat" : undefined}
                        active={activeAgentId === entry.id || (!!activeWorkspaceId && index.byAgent.get(entry.id)?.quick === true && index.byAgent.get(entry.id)?.workspaceId === activeWorkspaceId)}
                        onOpen={() => {
                          setHeld(needsMe ? { folderId: index.byAgent.get(entry.id)?.id ?? null, agentId: entry.id, reached: false } : null);
                          openUnfiled(entry);
                        }}
                        onAdopt={(title) => setDialog({ type: "adopt", agentId: entry.id, title })}
                        onDelete={quickFolderOf(index, entry.id) ? (title) => setDialog({ type: "delete-quick", folderId: quickFolderOf(index, entry.id) as string, title }) : undefined}
                        onContextMenu={(title, x, y) => openMenu(x, y, title, sessionItems({ agentId: entry.id, title, folderId: index.byAgent.get(entry.id)?.id ?? null, earlier: false, archived: false, provider: entry.session?.provider }, false))}
                      />
                    ))}
                    {unfiledShown.length > shownUnfiled.length ? (
                      <Pressable accessibilityRole="button" accessibilityLabel="Show all unfiled sessions" onPress={() => setShowAllUnfiled(true)} style={{ height: 28, justifyContent: "center", paddingLeft: 10 }}>
                        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Show {unfiledShown.length - shownUnfiled.length} more</Text>
                      </Pressable>
                    ) : null}
                  </>
                )}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      {drag ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: Math.max(4, drag.x - live.current.frameLeft + 10),
            top: drag.y - live.current.frameTop - 12,
            paddingHorizontal: 9,
            height: 26,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: c.accent,
            backgroundColor: c.surface2,
            justifyContent: "center",
            maxWidth: 220,
          }}
        >
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 12 }}>{draggedName}</Text>
        </View>
      ) : null}

      {menu ? <ContextMenu theme={theme} menu={menu} onClose={closeMenu} /> : null}

      <Dialogs theme={theme} tree={tree} index={index} state={dialog} setState={setDialog} openFolder={openFolder} openAgent={openAgent} refreshLists={refreshLists} />
    </View>
    </NeedsContext.Provider>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row" }}>{children}</View>;
}

function SearchLabel({ theme, children }: { theme: Theme; children: ReactNode }) {
  return (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, letterSpacing: 0.4, textTransform: "uppercase", paddingHorizontal: 10, paddingTop: 10, paddingBottom: 4 }}>
      {children}
    </Text>
  );
}

function SearchNote({ theme, children }: { theme: Theme; children: ReactNode }) {
  return (
    <View style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
      <Body theme={theme} muted>
        {children}
      </Body>
    </View>
  );
}

/** The id of the quick chat this session is, when it is one that has not been filed. */
function quickFolderOf(index: Index, agentId: string): string | null {
  const folder = index.byAgent.get(agentId);
  return folder?.quick ? folder.id : null;
}

/** Where a found conversation lives, in the user's words. */
function whereLabel(index: Index, hit: Pick<SearchHit, "folderId" | "archived" | "earlier">): string {
  const folder = hit.folderId ? index.byId.get(hit.folderId) : undefined;
  if (!folder || folder.quick) return hit.archived ? "Not in a folder · archived" : "Not in a folder";
  const above = folder.parentId ? pathLabel(index, folder.parentId) : "Top level";
  // An earlier conversation is titled by itself, so name the folder it belongs to.
  if (hit.earlier) return `${pathLabel(index, folder.id)} · earlier conversation`;
  return folder.archivedAt ? `${above} · archived` : above;
}
