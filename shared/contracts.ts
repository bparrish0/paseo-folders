import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Agent settings a folder starts new sessions with. */
export const DefaultsSchema = z.object({
  provider: z.string(),
  model: z.string().nullable().default(null),
  modeId: z.string().nullable().default(null),
  thinkingOptionId: z.string().nullable().default(null),
  /** Provider options such as speed. Only the keys the folder sets. */
  options: z.record(z.string(), z.json()).default({}),
});
export type Defaults = z.infer<typeof DefaultsSchema>;

export const EarlierSchema = z.object({
  agentId: z.string(),
  title: z.string().nullable(),
  endedAt: z.string(),
});

export const FolderSchema = z.object({
  id: z.string(),
  name: z.string(),
  parentId: z.string().nullable(),
  /** Position among siblings. */
  order: z.number(),
  /** Real directory. Never changes after creation. */
  path: z.string(),
  /** True when this folder points at a session that existed before, in a directory Folders does not own. */
  adopted: z.boolean(),
  createdAt: z.string(),
  archivedAt: z.string().nullable(),
  /** The folder whose conversation this one started from, if it was forked. */
  forkOf: z.string().nullable(),
  workspaceId: z.string().nullable(),
  /** The folder's one live session. Null until the first message, and after Start over. */
  agentId: z.string().nullable(),
  earlier: z.array(EarlierSchema),
  instructions: z.string(),
  inheritParents: z.boolean(),
  includeShared: z.boolean(),
  /** Null: use the parent's defaults. */
  defaults: DefaultsSchema.nullable(),
  /**
   * A quick chat: a session with its own directory and workspace that is in no folder yet. It is
   * listed under Unfiled, not in the tree, until it is put in a folder; then it is a folder like any other.
   */
  quick: z.boolean().default(false),
});
export type Folder = z.infer<typeof FolderSchema>;

export const TreeSchema = z.object({
  revision: z.number(),
  root: z.string(),
  /** Paseo project every folder workspace belongs to. Null until the first folder exists. */
  projectId: z.string().nullable(),
  folders: z.array(FolderSchema),
  deliverShared: z.boolean(),
  sharedLength: z.number(),
  /** What is pinned, on every device: folders by id and sessions outside them by agent id. */
  pins: z.object({ folders: z.array(z.string()), agents: z.array(z.string()) }).default({ folders: [], agents: [] }),
});
export type Tree = z.infer<typeof TreeSchema>;

const Empty = z.object({});
const FolderResult = z.object({ folder: FolderSchema });

export const treeGet = defineRpc({ name: "tree.get", input: Empty, output: TreeSchema });

export const treeChanges = defineSubscription({
  name: "tree.changes",
  input: Empty,
  event: z.object({ revision: z.number() }),
});

export const folderCreate = defineRpc({
  name: "folder.create",
  input: z.object({ parentId: z.string().nullable(), name: z.string().min(1).max(120) }),
  output: FolderResult,
});

export const ForkAgentSchema = z.union([
  z.literal("same"),
  z.literal("folder-default"),
  DefaultsSchema,
]);

export const folderFork = defineRpc({
  name: "folder.fork",
  input: z.object({
    /** The folder whose conversation is copied. The new folder is created under it. */
    sourceId: z.string().nullable().default(null),
    /**
     * Or a session that is in no folder (a quick chat, or one started outside Folders). Its fork
     * becomes a new top-level folder.
     */
    sourceAgentId: z.string().nullable().default(null),
    name: z.string().min(1).max(120),
    agent: ForkAgentSchema.default("same"),
    /** Optional first message for the fork. */
    prompt: z.string().default(""),
  }),
  output: FolderResult.extend({ messages: z.number(), omitted: z.number() }),
});

/**
 * Renames a folder or a session. A folder's name is also given to its conversation, so Paseo's
 * own tabs and lists agree; a session that is in no folder is renamed in Paseo.
 */
export const renameItem = defineRpc({
  name: "rename",
  input: z.object({ folderId: z.string().nullable().default(null), agentId: z.string().nullable().default(null), name: z.string().min(1).max(120) }),
  output: z.object({ ok: z.boolean() }),
});

export const folderUpdate = defineRpc({
  name: "folder.update",
  input: z.object({
    id: z.string(),
    name: z.string().min(1).max(120).optional(),
    instructions: z.string().optional(),
    inheritParents: z.boolean().optional(),
    includeShared: z.boolean().optional(),
    defaults: DefaultsSchema.nullable().optional(),
  }),
  output: FolderResult,
});

export const folderMove = defineRpc({
  name: "folder.move",
  input: z.object({
    id: z.string(),
    parentId: z.string().nullable(),
    /** Insert before this sibling. Omit to put it last. */
    beforeId: z.string().nullable().default(null),
  }),
  output: FolderResult,
});

export const folderArchive = defineRpc({
  name: "folder.archive",
  input: z.object({ id: z.string(), force: z.boolean().default(false) }),
  output: z.object({
    archived: z.array(z.string()),
    /** Names of folders with a working agent. Non-empty means nothing was archived; ask, then force. */
    busy: z.array(z.string()),
  }),
});

export const folderUnarchive = defineRpc({
  name: "folder.unarchive",
  input: z.object({ id: z.string() }),
  output: z.object({ unarchived: z.array(z.string()) }),
});

export const folderStartOver = defineRpc({
  name: "folder.start-over",
  input: z.object({ id: z.string() }),
  output: FolderResult,
});

export const folderAdopt = defineRpc({
  name: "folder.adopt",
  input: z.object({ agentId: z.string(), parentId: z.string().nullable(), name: z.string().max(120).default("") }),
  output: FolderResult,
});

/** A session that is in no folder, as the daemon knows it. */
export const UnfiledSessionSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string().nullable(),
  provider: z.string(),
  cwd: z.string(),
  /** Last activity, for ordering. */
  at: z.string().nullable(),
});
export type UnfiledSession = z.infer<typeof UnfiledSessionSchema>;

/**
 * Every session that is in no folder. The app's own list of sessions can miss ones started on
 * another device, so the sidebar asks the daemon, which knows them all.
 */
export const unfiledList = defineRpc({
  name: "unfiled.list",
  input: Empty,
  output: z.object({ sessions: z.array(UnfiledSessionSchema) }),
});

/** Starts a quick chat: a new session in its own workspace, listed under Unfiled. */
export const quickCreate = defineRpc({
  name: "quick.create",
  input: z.object({
    /** Start it with this agent. Null: the agent set for quick chats, else the one used last. */
    provider: z.string().nullable().default(null),
    /** The rest of the agent's settings, for callers that choose them. Unset: the agent's own. */
    model: z.string().nullable().optional(),
    modeId: z.string().nullable().optional(),
    thinkingOptionId: z.string().nullable().optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    /** The chat's name. Unset: Paseo names it from the first message. */
    title: z.string().max(200).nullable().optional(),
    /** The first message, sent as the chat starts. A chat started with a message is always a new one. */
    prompt: z.string().nullable().optional(),
  }),
  output: FolderResult.extend({
    agentId: z.string(),
    /** True when an untouched quick chat was handed back instead of making another. */
    reused: z.boolean(),
  }),
});

/** What deleting a quick chat would remove. */
export const quickDeletePreview = defineRpc({
  name: "quick.delete-preview",
  input: z.object({ id: z.string() }),
  output: z.object({
    /** Files in the chat's directory, not counting the ones Folders generates. */
    files: z.number(),
    sample: z.array(z.string()),
    /** The agent is in the middle of a turn. */
    working: z.boolean(),
    /** An agent whose own copy of the conversation Folders cannot remove, if any. */
    ownCopyKept: z.string().nullable(),
    path: z.string(),
  }),
});

/** Deletes an unfiled quick chat for good: its session, its directory and the agent's own copy. */
export const quickDelete = defineRpc({
  name: "quick.delete",
  input: z.object({ id: z.string() }),
  output: z.object({ deleted: z.boolean(), leftovers: z.array(z.string()) }),
});

export const folderCaptureDefaults = defineRpc({
  name: "folder.capture-defaults",
  input: z.object({ id: z.string() }),
  output: FolderResult,
});

export const LayerSchema = z.object({
  kind: z.enum(["shared", "folder", "location"]),
  title: z.string(),
  text: z.string(),
  /** False when a checkbox on this or a lower folder leaves the layer out. */
  active: z.boolean(),
  reason: z.string(),
});
export type Layer = z.infer<typeof LayerSchema>;

export const folderPreview = defineRpc({
  name: "folder.preview",
  input: z.object({ id: z.string() }),
  output: z.object({
    layers: z.array(LayerSchema),
    defaults: DefaultsSchema.nullable(),
    defaultsFrom: z.string().nullable(),
  }),
});

export const sharedGet = defineRpc({
  name: "shared.get",
  input: Empty,
  output: z.object({ text: z.string(), path: z.string(), sources: z.array(z.object({ label: z.string(), path: z.string() })) }),
});

export const sharedSet = defineRpc({
  name: "shared.set",
  input: z.object({ text: z.string() }),
  output: z.object({ length: z.number() }),
});

export const sharedImport = defineRpc({
  name: "shared.import",
  input: z.object({ path: z.string() }),
  output: z.object({ text: z.string() }),
});

export const SearchHitSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  provider: z.string(),
  /** The session itself is archived in Paseo. */
  archived: z.boolean(),
  folderId: z.string().nullable(),
  /** True when this is one of the folder's earlier conversations, not its current one. */
  earlier: z.boolean(),
  /** When the newest matching message was written. */
  at: z.string(),
  /** How many messages match. */
  count: z.number(),
  snippets: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string(), at: z.string() })),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const RecentSessionSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  provider: z.string(),
  /** The session itself is archived in Paseo. */
  archived: z.boolean(),
  folderId: z.string().nullable(),
  /** One of a folder's earlier conversations, not its current one. */
  earlier: z.boolean(),
  /** The folder's conversation began as a fork of another. */
  fork: z.boolean(),
  /** When the session last changed. */
  at: z.string(),
});
export type RecentSession = z.infer<typeof RecentSessionSchema>;

/** Every conversation touched lately, newest first, archived ones and forks included. */
export const recentList = defineRpc({
  name: "recent.list",
  input: z.object({ days: z.number().int().min(1).max(90).default(7) }),
  output: z.object({ sessions: z.array(RecentSessionSchema), days: z.number() }),
});

/** Finds messages that contain every word of the query, in any session on this host. */
export const searchText = defineRpc({
  name: "search.text",
  input: z.object({ query: z.string().max(200), limit: z.number().int().min(1).max(100).default(40) }),
  output: z.object({
    /** The words that were looked for, for highlighting. */
    terms: z.array(z.string()),
    hits: z.array(SearchHitSchema),
    /** Matching sessions left out by the limit. */
    more: z.number(),
    /** How many sessions were searched. */
    sessions: z.number(),
  }),
});

/** What a Codex session's context window is and can be. */
export const ContextInfoSchema = z.object({
  /** The window set on the folder. Null: Codex's own. */
  tokens: z.number().nullable(),
  model: z.string().nullable(),
  window: z.object({ standard: z.number(), max: z.number(), usablePercent: z.number() }).nullable(),
  /** What the session reports it can use now, after Codex's reserve. */
  current: z.number().nullable(),
  working: z.boolean(),
});
export type ContextInfo = z.infer<typeof ContextInfoSchema>;

export const contextGet = defineRpc({
  name: "context.get",
  input: z.object({ folderId: z.string() }),
  output: ContextInfoSchema,
});

/** Sets a folder's Codex context window, or clears it (null), and restarts its session if asked. */
export const contextSet = defineRpc({
  name: "context.set",
  input: z.object({ folderId: z.string(), tokens: z.number().int().nullable(), restart: z.boolean() }),
  output: z.object({ restarted: z.boolean() }),
});

/** Pins or unpins a folder, or a session by its agent id. */
export const pinSet = defineRpc({
  name: "pin.set",
  input: z.object({ kind: z.enum(["folder", "agent"]), id: z.string(), pinned: z.boolean() }),
  output: z.object({ pinned: z.boolean() }),
});

export const PinnedItemSchema = z.object({
  kind: z.enum(["folder", "agent"]),
  /** The folder id or the agent id that was pinned. */
  id: z.string(),
  title: z.string(),
  provider: z.string().nullable(),
  agentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  folderId: z.string().nullable(),
  archived: z.boolean(),
  earlier: z.boolean(),
  fork: z.boolean(),
});
export type PinnedItem = z.infer<typeof PinnedItemSchema>;

/** Everything pinned: in the order you arranged, else A to Z by name. */
export const pinList = defineRpc({
  name: "pin.list",
  input: z.object({}),
  output: z.object({ items: z.array(PinnedItemSchema), arranged: z.boolean() }),
});

/** Sets the order of the pinned list, as "folder:<id>" and "agent:<id>" keys. Null: A to Z again. */
export const pinOrder = defineRpc({
  name: "pin.order",
  input: z.object({ keys: z.array(z.string()).nullable() }),
  output: z.object({ arranged: z.boolean() }),
});
