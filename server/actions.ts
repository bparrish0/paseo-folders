import { randomBytes } from "node:crypto";
import { runPaseo } from "./cli";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Defaults, Folder } from "../shared/contracts";
import { resolveDefaults } from "./instructions";
import { findAgent } from "./agents";
import { allocateDirectory, syncDisk, syncLocations, writeFolderFile } from "./layout";
import type { Store } from "./store";
import { buildTranscript } from "./transcript";

type PaseoApi = PluginHandlerContext["paseo"];

export const FOLDER_KEY = "folders.id";
/** Set to true by another plugin on a session it starts, to have it kept as a quick chat. */
export const QUICK_KEY = "folders.quick";

/** Agents this plugin is archiving itself, so the archive hook leaves the folder's link in place. */
export const ownArchives = new Set<string>();

function newId(): string {
  return `fld_${randomBytes(6).toString("hex")}`;
}

function cleanName(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("Give the folder a name.");
  return clean;
}

function nextOrder(store: Store, parentId: string | null): number {
  const siblings = store.children(parentId);
  return siblings.length ? Math.max(...siblings.map((item) => item.order)) + 1 : 0;
}

async function ensureProject(store: Store, paseo: PaseoApi): Promise<string> {
  if (store.state.projectId) return store.state.projectId;
  await mkdir(store.root, { recursive: true });
  // Opening the root registers it as one Paseo project. Every folder's workspace joins that project,
  // so Paseo's own sidebar shows a single project instead of one per folder.
  const rootWorkspace = await paseo.workspaces.open(store.root);
  if (!rootWorkspace.projectId) throw new Error("Paseo did not create a project for the root folder.");
  store.state.projectId = rootWorkspace.projectId;
  return rootWorkspace.projectId;
}

async function createWorkspace(store: Store, paseo: PaseoApi, path: string, title: string): Promise<string> {
  const create = async () => {
    const projectId = await ensureProject(store, paseo);
    return paseo.workspaces.create({ source: { kind: "directory", path, projectId }, title });
  };
  try {
    return (await create()).id;
  } catch (error) {
    // The recorded project may have been deleted in Paseo. Register the root again and retry once.
    console.error("[folders] workspace creation failed; registering the root again", error);
    store.state.projectId = null;
    return (await create()).id;
  }
}

async function addFolder(
  store: Store,
  paseo: PaseoApi,
  input: { parentId: string | null; name: string; forkOf?: string | null; quick?: boolean; directoryName?: string },
): Promise<Folder> {
  const name = cleanName(input.name);
  if (input.parentId) store.get(input.parentId);
  const path = await allocateDirectory(store, input.directoryName ?? name);
  const workspaceId = await createWorkspace(store, paseo, path, name);
  const folder: Folder = {
    id: newId(),
    name,
    parentId: input.parentId,
    order: input.quick ? 0 : nextOrder(store, input.parentId),
    path,
    adopted: false,
    createdAt: new Date().toISOString(),
    archivedAt: null,
    forkOf: input.forkOf ?? null,
    workspaceId,
    agentId: null,
    earlier: [],
    instructions: "",
    inheritParents: true,
    includeShared: true,
    defaults: null,
    quick: input.quick ?? false,
  };
  store.state.folders[folder.id] = folder;
  await syncDisk(store);
  return folder;
}

export function createFolder(store: Store, paseo: PaseoApi, input: { parentId: string | null; name: string }): Promise<Folder> {
  return store.mutate(() => addFolder(store, paseo, input));
}

/** Paseo names an agent "provider/model". A default without a model takes the provider's own default. */
async function providerString(paseo: PaseoApi, defaults: Pick<Defaults, "provider" | "model">): Promise<string> {
  if (defaults.model) return `${defaults.provider}/${defaults.model}`;
  const pick = (entries: Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>>["entries"]) => {
    const found = entries.find((item) => item.provider === defaults.provider);
    return { entry: found, model: found?.models?.find((item) => item.isDefault) ?? found?.models?.[0] };
  };
  let { entry, model } = pick((await paseo.providers.snapshot()).entries);
  if (!model) {
    // Just after Paseo starts, the agents are still being looked up.
    ({ entry, model } = pick((await paseo.providers.waitForReady()).entries));
  }
  if (!model) throw new Error(`${entry?.label ?? defaults.provider} has no model available on this host right now.`);
  return `${defaults.provider}/${model.id}`;
}

async function agentDefaults(paseo: PaseoApi, agentId: string): Promise<Defaults> {
  const result = await paseo.agents.ref(agentId).refresh();
  const agent = result?.agent;
  if (!agent) throw new Error("That session no longer exists.");
  return {
    provider: agent.provider,
    model: agent.model ?? null,
    modeId: agent.currentModeId ?? null,
    thinkingOptionId: agent.thinkingOptionId ?? null,
    options: (agent.options ?? {}) as Defaults["options"],
  };
}

export async function forkFolder(
  store: Store,
  paseo: PaseoApi,
  input: { sourceId: string | null; sourceAgentId: string | null; name: string; agent: "same" | "folder-default" | Defaults; prompt: string },
): Promise<{ folder: Folder; messages: number; omitted: number }> {
  // The source is a folder's current conversation, or a session in no folder (a quick chat or one
  // started outside Folders). Only a real folder gets its fork as a subfolder; the rest go to the top level.
  const source = input.sourceId ? store.get(input.sourceId) : input.sourceAgentId ? store.byAgent(input.sourceAgentId) : null;
  const sourceAgentId = input.sourceId ? source?.agentId ?? null : input.sourceAgentId;
  const inTree = !!source && !source.quick && source.agentId === sourceAgentId;
  const label = inTree && source ? source.name : "that conversation";
  if (!sourceAgentId) throw new Error(`"${source?.name ?? "That session"}" has no conversation to fork yet.`);
  // Read the conversation before changing anything, so a failure here leaves no empty folder behind.
  const transcript = await buildTranscript(paseo, sourceAgentId);
  if (transcript.messages === 0) throw new Error(inTree ? `"${label}" has no conversation to fork yet.` : "That chat has no messages yet, so there is nothing to fork.");

  // Settle which agent runs the fork first too, for the same reason.
  let config: Defaults;
  if (input.agent === "same") config = await agentDefaults(paseo, sourceAgentId);
  else if (input.agent === "folder-default") config = (inTree && source ? resolveDefaults(store, source.id).defaults : null) ?? (await agentDefaults(paseo, sourceAgentId));
  else config = input.agent;
  const provider = await providerString(paseo, config);

  const sourceTitle = inTree ? null : ((await paseo.agents.ref(sourceAgentId).refresh().catch(() => null))?.agent?.title ?? source?.name ?? "a conversation");
  const folder = await store.mutate(() => addFolder(store, paseo, { parentId: inTree && source ? source.id : null, name: input.name, forkOf: source?.id ?? null }));
  const sourcePath = inTree && source ? store.treePath(source.id) : `${sourceTitle}`;
  await writeFolderFile(folder, "fork-transcript.md", `# Conversation in "${sourcePath}" up to the fork\n\n${transcript.full}\n`);

  const ask = input.prompt.trim();
  const prompt = [
    `This session is a fork of an earlier conversation, "${sourcePath}". The attached transcript is that conversation up to the fork. Treat it as what you and I have already said and done, and carry on from there.`,
    ask || "Reply with one short line confirming you have read it, then wait for my next message.",
  ].join("\n\n");

  const agent = await paseo.workspaces.ref(folder.workspaceId as string).agents.create({
    config: {
      provider,
      ...(config.modeId ? { modeId: config.modeId } : {}),
      ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
      ...(Object.keys(config.options).length ? { options: config.options } : {}),
    },
    title: folder.name,
    metadata: { [FOLDER_KEY]: folder.id },
    prompt,
    attachments: [
      { type: "text", mimeType: "text/plain", title: `Conversation in ${sourcePath} up to the fork`, text: transcript.handoff },
    ],
  }).catch((error: unknown) => {
    // The folder exists by now and Folders deletes nothing, so say plainly what is left.
    throw new Error(`The folder "${folder.name}" was made, but its session could not start: ${error instanceof Error ? error.message : String(error)}. The copied conversation is saved in the folder as .paseo-folder/fork-transcript.md.`);
  });
  const updated = await store.mutate(() => {
    const current = store.get(folder.id);
    current.agentId = agent.id;
    return current;
  });
  return { folder: updated, messages: transcript.messages, omitted: transcript.omitted };
}

export interface UpdateInput {
  id: string;
  name?: string;
  instructions?: string;
  inheritParents?: boolean;
  includeShared?: boolean;
  defaults?: Defaults | null;
}

/** Returns the folder and whether what its sessions are told changed. */
export async function updateFolder(store: Store, paseo: PaseoApi, input: UpdateInput): Promise<{ folder: Folder; instructionsChanged: boolean }> {
  let instructionsChanged = false;
  let renamed = false;
  const folder = await store.mutate(async () => {
    const current = store.get(input.id);
    if (input.name !== undefined) {
      const name = cleanName(input.name);
      if (name !== current.name) {
        current.name = name;
        renamed = true;
        instructionsChanged = true;
      }
    }
    if (input.instructions !== undefined && input.instructions !== current.instructions) {
      current.instructions = input.instructions;
      instructionsChanged = true;
    }
    if (input.inheritParents !== undefined && input.inheritParents !== current.inheritParents) {
      current.inheritParents = input.inheritParents;
      instructionsChanged = true;
    }
    if (input.includeShared !== undefined && input.includeShared !== current.includeShared) {
      current.includeShared = input.includeShared;
      instructionsChanged = true;
    }
    if (input.defaults !== undefined) current.defaults = input.defaults;
    if (renamed) await syncDisk(store);
    return current;
  });
  if (renamed) await titleWorkspace(paseo, folder);
  return { folder, instructionsChanged };
}

/** Paseo shows the workspace's title in the header; keep it the folder's name. */
async function titleWorkspace(paseo: PaseoApi, folder: Folder): Promise<void> {
  if (!folder.workspaceId || folder.adopted) return;
  try {
    await paseo.workspaces.ref(folder.workspaceId).setTitle(folder.name);
  } catch (error) {
    console.error("[folders] could not rename the workspace", error);
  }
}

// ---- quick chats -----------------------------------------------------------------------------

const QUICK_NAME = "Quick chat";

/** The agent of the session the user talked to most recently, as the nearest thing to "my usual". */
async function lastUsedAgent(paseo: PaseoApi): Promise<Defaults | null> {
  const list = await paseo.agents.list({ filter: { includeArchived: true } });
  let best: (typeof list.entries)[number]["agent"] | null = null;
  for (const { agent } of list.entries) {
    if (!agent.lastUserMessageAt) continue;
    if (!best || String(agent.lastUserMessageAt) > String(best.lastUserMessageAt)) best = agent;
  }
  if (!best) return null;
  return { provider: best.provider, model: best.model ?? null, modeId: best.currentModeId ?? null, thinkingOptionId: best.thinkingOptionId ?? null, options: {} };
}

async function firstReadyAgent(paseo: PaseoApi): Promise<Defaults> {
  const snapshot = await paseo.providers.snapshot();
  const entry = snapshot.entries.find((item) => item.status === "ready");
  if (!entry) throw new Error("No agent is ready on this host. Check Settings › Providers.");
  return { provider: entry.provider, model: null, modeId: null, thinkingOptionId: null, options: {} };
}

/**
 * Starts a session in a new directory and workspace of its own, in no folder. A quick chat that was
 * started and never used is handed back instead, so clicking twice does not leave empty sessions behind.
 */
export async function createQuickChat(
  store: Store,
  paseo: PaseoApi,
  input: {
    provider: string | null;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
    options?: Record<string, unknown>;
    title?: string | null;
    prompt?: string | null;
  },
  preset: Defaults | null,
): Promise<{ folder: Folder; agentId: string; reused: boolean }> {
  const chosen = !!input.provider && (input.model != null || input.modeId != null || input.thinkingOptionId != null || input.options !== undefined);
  // A "provider/model" string is split, as Paseo writes it.
  const [ownProvider, ownModel] = input.provider?.includes("/") ? [input.provider.slice(0, input.provider.indexOf("/")), input.provider.slice(input.provider.indexOf("/") + 1)] : [input.provider, null];
  const config: Defaults = chosen || ownModel
    ? {
        provider: ownProvider as string,
        model: input.model ?? ownModel ?? null,
        modeId: input.modeId ?? null,
        thinkingOptionId: input.thinkingOptionId ?? null,
        options: (input.options ?? {}) as Defaults["options"],
      }
    : input.provider
    ? preset?.provider === input.provider
      ? preset
      : { provider: input.provider, model: null, modeId: null, thinkingOptionId: null, options: {} }
    : preset ?? (await lastUsedAgent(paseo)) ?? (await firstReadyAgent(paseo));

  const unused = Object.values(store.state.folders)
    .filter((folder) => folder.quick && !folder.archivedAt && folder.agentId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5);
  const prompt = input.prompt?.trim() || null;
  const title = input.title?.replace(/\s+/g, " ").trim().slice(0, 120) || null;
  for (const folder of prompt ? [] : unused) {
    try {
      const agent = (await paseo.agents.ref(folder.agentId as string).refresh())?.agent;
      // An empty chat started with other settings, say before the speed was changed, is not the chat asked for.
      const current = (agent?.options ?? {}) as Record<string, unknown>;
      const same =
        !!agent &&
        (!config.model || agent.model === config.model) &&
        (!config.thinkingOptionId || agent.thinkingOptionId === config.thinkingOptionId) &&
        Object.entries(config.options).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value));
      if (agent && same && !agent.archivedAt && !agent.lastUserMessageAt && agent.status === "idle" && agent.provider === config.provider) {
        return { folder, agentId: agent.id, reused: true };
      }
    } catch {
      // not reusable
    }
  }

  const provider = await providerString(paseo, config);
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  const folder = await store.mutate(() => addFolder(store, paseo, { parentId: null, name: title ?? QUICK_NAME, quick: true, directoryName: `chat-${day}` }));
  const agent = await paseo.workspaces
    .ref(folder.workspaceId as string)
    .agents.create({
      config: {
        provider,
        ...(config.modeId ? { modeId: config.modeId } : {}),
        ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
        ...(Object.keys(config.options).length ? { options: config.options } : {}),
      },
      metadata: { [FOLDER_KEY]: folder.id },
      ...(title ? { title } : {}),
      ...(prompt ? { prompt } : {}),
    })
    .catch(async (error: unknown) => {
      // Nothing was said in it and Folders deletes nothing, so hide the empty shell.
      await store.mutate(() => {
        store.get(folder.id).archivedAt = new Date().toISOString();
      });
      throw new Error(`The quick chat could not start: ${error instanceof Error ? error.message : String(error)}`);
    });
  const updated = await store.mutate(() => {
    const current = store.get(folder.id);
    current.agentId = agent.id;
    return current;
  });
  return { folder: updated, agentId: agent.id, reused: false };
}

/**
 * Makes a quick chat of a session another plugin is starting (Assistant marks its chats this way),
 * so it is listed, named and deletable like any other. Runs before the session exists. The other
 * plugin has already made the directory and the workspace.
 */
export async function registerQuickChat(store: Store, input: { workspaceId: string; path: string; title: string | null }): Promise<Folder | null> {
  // Only a directory of its own under the Folders root: deleting a quick chat deletes its directory.
  if (dirname(input.path) !== join(store.root, "folders")) return null;
  if (Object.values(store.state.folders).some((item) => item.path === input.path)) return null;
  return store.mutate(async () => {
    const folder: Folder = {
      id: newId(),
      name: input.title?.replace(/\s+/g, " ").trim().slice(0, 120) || QUICK_NAME,
      parentId: null,
      order: 0,
      path: input.path,
      adopted: false,
      createdAt: new Date().toISOString(),
      archivedAt: null,
      forkOf: null,
      workspaceId: input.workspaceId,
      agentId: null,
      earlier: [],
      instructions: "",
      inheritParents: true,
      includeShared: true,
      defaults: null,
      quick: true,
    };
    store.state.folders[folder.id] = folder;
    await syncDisk(store);
    return folder;
  });
}

/** A quick chat is known by its session's title, which Paseo writes from the first message. */
export async function nameQuickChat(store: Store, paseo: PaseoApi, agentId: string, title: string | null): Promise<void> {
  const name = (title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const folder = Object.values(store.state.folders).find((item) => item.quick && item.agentId === agentId);
  if (!folder || !name || folder.name === name) return;
  await store.mutate(async () => {
    store.get(folder.id).name = name;
    // The chat's own note says what it is called, so it follows the name too.
    await syncLocations(store);
  });
  await titleWorkspace(paseo, { ...folder, name });
}

export function moveFolder(store: Store, input: { id: string; parentId: string | null; beforeId: string | null }): Promise<Folder> {
  return store.mutate(async () => {
    const folder = store.get(input.id);
    if (input.parentId) {
      const target = store.get(input.parentId);
      if (target.id === folder.id || store.ancestry(target.id).some((item) => item.id === folder.id)) {
        throw new Error("A folder cannot be moved into itself or into one of its own subfolders.");
      }
    }
    const siblings = store.children(input.parentId).filter((item) => item.id !== folder.id);
    const at = input.beforeId ? siblings.findIndex((item) => item.id === input.beforeId) : -1;
    if (at >= 0) siblings.splice(at, 0, folder);
    else siblings.push(folder);
    folder.parentId = input.parentId;
    siblings.forEach((item, index) => {
      item.order = index;
    });
    await syncDisk(store);
    return folder;
  });
}

async function isWorking(paseo: PaseoApi, agentId: string): Promise<boolean> {
  try {
    const result = await paseo.agents.ref(agentId).refresh();
    return result?.agent?.status === "running" && !result.agent.archivedAt;
  } catch {
    return false;
  }
}

async function archiveAgent(paseo: PaseoApi, agentId: string): Promise<void> {
  ownArchives.add(agentId);
  try {
    const result = await paseo.agents.ref(agentId).refresh();
    if (result?.agent && !result.agent.archivedAt) await paseo.agents.ref(agentId).archive();
  } catch (error) {
    console.error("[folders] could not archive the session", agentId, error);
  } finally {
    // The archive hook arrives after the call returns; keep the mark a little longer.
    setTimeout(() => ownArchives.delete(agentId), 15_000);
  }
}

/**
 * Hides a folder and everything under it, and archives their sessions. Nothing on disk changes,
 * and the workspaces stay, because Paseo cannot bring an archived workspace back from a plugin.
 */
export async function archiveFolder(store: Store, paseo: PaseoApi, input: { id: string; force: boolean }): Promise<{ archived: string[]; busy: string[] }> {
  const branch = [store.get(input.id), ...store.descendants(input.id)].filter((item) => !item.archivedAt);
  if (!input.force) {
    const busy: string[] = [];
    for (const item of branch) if (item.agentId && (await isWorking(paseo, item.agentId))) busy.push(item.name);
    if (busy.length) return { archived: [], busy };
  }
  for (const item of branch) if (item.agentId) await archiveAgent(paseo, item.agentId);
  const stamp = new Date().toISOString();
  await store.mutate(async () => {
    for (const item of branch) store.get(item.id).archivedAt = stamp;
    await syncDisk(store);
  });
  return { archived: branch.map((item) => item.id), busy: [] };
}

/** Shows a folder again, with the folders above it and the subfolders that were archived with it. */
export function unarchiveFolder(store: Store, input: { id: string }): Promise<{ unarchived: string[] }> {
  return store.mutate(async () => {
    const folder = store.get(input.id);
    const stamp = folder.archivedAt;
    const changed: string[] = [];
    const restore = (item: Folder) => {
      if (!item.archivedAt) return;
      item.archivedAt = null;
      changed.push(item.id);
    };
    for (const item of store.ancestry(folder.id)) restore(item);
    for (const item of store.descendants(folder.id)) if (item.archivedAt === stamp) restore(item);
    await syncDisk(store);
    return { unarchived: changed };
  });
}

/**
 * A session the user woke up in Paseo itself, with Unarchive or a new message, puts its folder back in
 * step: an archived folder shows again, and an earlier conversation becomes the folder's conversation
 * when the folder has none.
 */
export async function reviveSession(store: Store, agentId: string): Promise<boolean> {
  const all = Object.values(store.state.folders);
  const owner = all.find((item) => item.agentId === agentId);
  const earlier = owner ? undefined : all.find((item) => !item.agentId && !item.adopted && item.earlier.some((entry) => entry.agentId === agentId));
  const folder = owner ?? earlier;
  if (!folder) return false;
  if (owner && !store.ancestry(owner.id).some((item) => item.archivedAt)) return false;
  await store.mutate(async () => {
    const current = store.get(folder.id);
    if (earlier) {
      current.earlier = current.earlier.filter((entry) => entry.agentId !== agentId);
      current.agentId = agentId;
    }
    for (const item of store.ancestry(current.id)) item.archivedAt = null;
    await syncDisk(store);
  });
  return true;
}

/** Archives the folder's conversation and leaves the folder ready for a new one. */
export async function startOver(store: Store, paseo: PaseoApi, input: { id: string }): Promise<Folder> {
  const folder = store.get(input.id);
  if (folder.adopted) throw new Error("This folder points at a session that existed before Folders. Start over works in folders created here.");
  const agentId = folder.agentId;
  if (!agentId) return folder;
  let title: string | null = folder.name;
  try {
    title = (await paseo.agents.ref(agentId).refresh())?.agent?.title ?? folder.name;
  } catch {
    // keep the folder name
  }
  await archiveAgent(paseo, agentId);
  return store.mutate(() => {
    const current = store.get(input.id);
    if (current.agentId === agentId) {
      current.earlier.unshift({ agentId, title, endedAt: new Date().toISOString() });
      current.agentId = null;
    }
    return current;
  });
}

/** Adds a session that existed before Folders to the tree, where it already lives. */
export async function adoptAgent(store: Store, paseo: PaseoApi, input: { agentId: string; parentId: string | null; name: string }): Promise<Folder> {
  // Looked up through the command line too: the plugin SDK does not see a chat that is in no project.
  const agent = await findAgent(paseo, input.agentId);
  if (!agent) throw new Error("That session no longer exists.");
  const filed = await store.mutate(async () => {
    const existing = store.byAgent(agent.id);
    if (!existing?.quick) return null;
    // A quick chat already has its own directory and workspace, so it becomes a folder as it is.
    if (input.parentId) store.get(input.parentId);
    existing.name = cleanName(input.name || agent.title || existing.name);
    existing.parentId = input.parentId;
    existing.order = nextOrder(store, input.parentId);
    existing.archivedAt = null;
    existing.quick = false;
    await syncDisk(store);
    return existing;
  });
  if (filed) {
    await titleWorkspace(paseo, filed);
    await nameSessionAsFolder(agent.id, agent.title, filed.name);
    return filed;
  }
  const adopted = await store.mutate(async () => {
    const existing = store.byAgent(agent.id);
    if (existing) throw new Error(`That session is already in the folder "${existing.name}".`);
    if (input.parentId) store.get(input.parentId);
    const folder: Folder = {
      id: newId(),
      name: cleanName(input.name || agent.title || "Session"),
      parentId: input.parentId,
      order: nextOrder(store, input.parentId),
      path: agent.cwd,
      adopted: true,
      createdAt: new Date().toISOString(),
      archivedAt: null,
      forkOf: null,
      workspaceId: agent.workspaceId ?? null,
      agentId: agent.id,
      earlier: [],
      instructions: "",
      inheritParents: true,
      includeShared: true,
      defaults: null,
      quick: false,
    };
    store.state.folders[folder.id] = folder;
    await syncDisk(store);
    return folder;
  });
  await nameSessionAsFolder(agent.id, agent.title, adopted.name);
  return adopted;
}

/** A session put in a folder under another name takes that name too, so Paseo's tabs say the same as the tree. */
async function nameSessionAsFolder(agentId: string, current: string | null | undefined, name: string): Promise<void> {
  if ((current ?? "").trim() === name) return;
  await renameSession(agentId, name).catch((error) => console.error("[folders] could not name the filed session", error));
}

export async function captureDefaults(store: Store, paseo: PaseoApi, input: { id: string }): Promise<Folder> {
  const folder = store.get(input.id);
  if (!folder.agentId) throw new Error("This folder has no session to copy settings from yet.");
  const defaults = await agentDefaults(paseo, folder.agentId);
  return store.mutate(() => {
    const current = store.get(input.id);
    current.defaults = defaults;
    return current;
  });
}

/**
 * Reopens idle sessions so changed instructions take effect now. A working session is left alone;
 * it picks the change up the next time Paseo reopens it.
 */
export async function refreshSessions(paseo: PaseoApi, folders: Folder[]): Promise<void> {
  for (const folder of folders) {
    if (!folder.agentId || folder.archivedAt) continue;
    try {
      const result = await paseo.agents.ref(folder.agentId).refresh();
      const agent = result?.agent;
      if (!agent || agent.archivedAt || agent.status !== "idle") continue;
      await paseo.agents.ref(folder.agentId).reload();
    } catch (error) {
      console.error(`[folders] could not refresh the session in ${folder.name}`, error);
    }
  }
}

/** Gives a session a name in Paseo. Best effort: a folder's own name stands even if this fails. */
async function renameSession(agentId: string, name: string): Promise<void> {
  try {
    await runPaseo(["agent", "update", agentId, "--name", name, "--json"]);
  } catch (error) {
    console.error("[folders] could not rename the session", error);
    throw new Error(`Paseo could not rename the session: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Renames a folder (and its current conversation, so Paseo's tabs agree), a quick chat, or a
 * session that is in no folder. Returns the folders whose instructions mention the new name.
 */
export async function renameItem(store: Store, paseo: PaseoApi, input: { folderId: string | null; agentId: string | null; name: string }): Promise<Folder[]> {
  const name = input.name.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!name) throw new Error("Give it a name.");
  const folder = input.folderId ? store.get(input.folderId) : input.agentId ? store.byAgent(input.agentId) : null;
  const agentId = input.agentId ?? folder?.agentId ?? null;
  if (folder && !folder.quick && (input.folderId || folder.agentId === agentId)) {
    const { folder: renamed } = await updateFolder(store, paseo, { id: folder.id, name });
    if (renamed.agentId) await renameSession(renamed.agentId, name).catch(() => undefined);
    return [renamed, ...store.descendants(renamed.id)];
  }
  if (!agentId) throw new Error("There is nothing to rename.");
  await renameSession(agentId, name);
  // A quick chat goes by its session's name; its workspace is titled to match.
  if (folder?.quick) await nameQuickChat(store, paseo, agentId, name);
  return [];
}
