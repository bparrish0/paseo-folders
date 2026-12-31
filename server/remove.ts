import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Folder } from "../shared/contracts";
import { ownArchives } from "./actions";
import { runPaseo } from "./cli";
import { forgetContext } from "./context";
import { forgetPin } from "./pins";
import { FOLDER_META, syncDisk } from "./layout";
import type { Store } from "./store";

type PaseoApi = PluginHandlerContext["paseo"];

/**
 * The one place Folders deletes anything. It deletes a quick chat that is still unfiled, and only
 * that: its session, the directory Folders made for it, and the agent's own copy of the conversation.
 * Folders and filed chats are never deleted, only archived.
 */

/** Agents that keep each conversation in one file named after the session. */
const OWN_COPY_REMOVABLE = new Set(["claude", "codex", "pi"]);
const SESSION_ID = /^[0-9a-f][0-9a-f-]{15,63}$/i;
const COUNT_CAP = 2000;

interface Session {
  agentId: string;
  provider: string;
  sessionId: string | null;
  working: boolean;
  /** Whether anything was ever said in it. An unused chat has no conversation for its agent to keep. */
  used: boolean;
}

function deletable(store: Store, id: string): Folder {
  const folder = store.get(id);
  if (!folder.quick || folder.adopted) throw new Error("Only a quick chat that is not in a folder can be deleted. Folders are archived instead.");
  const home = join(store.root, "folders") + sep;
  if (!folder.path.startsWith(home) || folder.path.length <= home.length || basename(folder.path).startsWith(".")) {
    throw new Error("This chat's directory is not one Folders made, so it will not be deleted.");
  }
  return folder;
}

async function sessionsOf(paseo: PaseoApi, folder: Folder): Promise<Session[]> {
  const ids = [folder.agentId, ...folder.earlier.map((entry) => entry.agentId)].filter((id): id is string => !!id);
  const sessions: Session[] = [];
  for (const agentId of ids) {
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!agent) continue;
    const sessionId = (agent.persistence as { sessionId?: unknown } | null | undefined)?.sessionId;
    sessions.push({
      agentId,
      provider: agent.provider,
      sessionId: typeof sessionId === "string" && SESSION_ID.test(sessionId) ? sessionId : null,
      working: agent.status === "running" || agent.status === "initializing",
      used: !!agent.lastUserMessageAt,
    });
  }
  return sessions;
}

/** Files the chat's agent wrote into its directory, not counting what Folders generates there. */
async function ownFiles(directory: string): Promise<{ count: number; sample: string[] }> {
  const sample: string[] = [];
  let count = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= COUNT_CAP) return;
      if (!prefix && entry.name === FOLDER_META) continue;
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), `${name}/`);
      } else {
        count += 1;
        if (sample.length < 5) sample.push(name);
      }
    }
  };
  await walk(directory, "");
  return { count, sample };
}

export async function previewQuickDelete(
  store: Store,
  paseo: PaseoApi,
  input: { id: string },
): Promise<{ files: number; sample: string[]; working: boolean; ownCopyKept: string | null; path: string }> {
  const folder = deletable(store, input.id);
  const sessions = await sessionsOf(paseo, folder);
  const files = await ownFiles(folder.path);
  const kept = sessions.find((session) => session.used && (!OWN_COPY_REMOVABLE.has(session.provider) || !session.sessionId));
  return { files: files.count, sample: files.sample, working: sessions.some((session) => session.working), ownCopyKept: kept?.provider ?? null, path: folder.path };
}

async function removeFile(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile()) return false;
    await rm(path);
    return true;
  } catch {
    return false;
  }
}

/** Removes a directory only when nothing is left in it. */
async function removeIfEmpty(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch {
    // not empty, or not there
  }
}

async function listDirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name));
  } catch {
    return [];
  }
}

/**
 * The agent's own record of the conversation. Each of these agents keeps it in a file whose name
 * carries the session's id, so only that session's file is touched.
 */
async function removeOwnCopy(session: Session, cwd: string): Promise<boolean> {
  const id = session.sessionId;
  if (!id || !OWN_COPY_REMOVABLE.has(session.provider)) return false;
  if (session.provider === "claude") {
    const project = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    const removed = await removeFile(join(project, `${id}.jsonl`));
    // Tool output of that session, and the project folder when this was its only conversation.
    await rm(join(project, id), { recursive: true, force: true }).catch(() => undefined);
    await removeIfEmpty(join(project, "memory"));
    await removeIfEmpty(project);
    return removed;
  }
  if (session.provider === "codex") {
    for (const year of await listDirs(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions"))) {
      for (const month of await listDirs(year)) {
        for (const day of await listDirs(month)) {
          const names = await readdir(day).catch(() => [] as string[]);
          const name = names.find((item) => item.endsWith(`-${id}.jsonl`));
          if (name) return removeFile(join(day, name));
        }
      }
    }
    return false;
  }
  for (const dir of await listDirs(join(homedir(), ".pi", "agent", "sessions"))) {
    const names = await readdir(dir).catch(() => [] as string[]);
    const name = names.find((item) => item.endsWith(`_${id}.jsonl`));
    if (name) {
      const removed = await removeFile(join(dir, name));
      await removeIfEmpty(dir);
      return removed;
    }
  }
  return false;
}

/** Paseo's SDK can only archive a session. Its command line can delete one for good. */
async function hardDelete(paseo: PaseoApi, agentId: string): Promise<void> {
  try {
    await runPaseo(["agent", "delete", agentId, "--json"]);
  } catch (error) {
    throw new Error(`Paseo could not delete the session, so nothing was removed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const still = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
  if (still) throw new Error("Paseo reported the session deleted, but it is still there. Nothing else was removed.");
}

export async function deleteQuickChat(store: Store, paseo: PaseoApi, input: { id: string }): Promise<{ deleted: boolean; leftovers: string[] }> {
  const folder = deletable(store, input.id);
  const sessions = await sessionsOf(paseo, folder);
  const leftovers: string[] = [];

  // The session first: if Paseo refuses, everything is still as it was.
  for (const session of sessions) {
    ownArchives.add(session.agentId);
    setTimeout(() => ownArchives.delete(session.agentId), 60_000);
    await hardDelete(paseo, session.agentId);
  }
  for (const session of sessions) {
    const removed = await removeOwnCopy(session, folder.path);
    if (!removed && session.used) leftovers.push(`${session.provider} keeps its own copy of the conversation`);
  }

  if (folder.workspaceId) {
    try {
      await paseo.workspaces.ref(folder.workspaceId).archive();
    } catch (error) {
      console.error("[folders] could not archive the deleted chat's workspace", error);
      leftovers.push("its empty workspace is still listed in Paseo");
    }
  }

  // Checked once more, right before the only recursive delete in the plugin.
  const checked = deletable(store, input.id);
  try {
    const stat = await lstat(checked.path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) await rm(checked.path, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[folders] could not remove the deleted chat's directory", error);
      leftovers.push(`its directory ${checked.path}`);
    }
  }

  await forgetContext(checked);
  await forgetPin(store, { folderId: checked.id, agentId: checked.agentId });
  await store.mutate(async () => {
    delete store.state.folders[input.id];
    await syncDisk(store);
  });
  return { deleted: true, leftovers };
}
