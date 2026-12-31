import { copyFile, mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Folder } from "../shared/contracts";
import type { Store } from "./store";

type PaseoApi = PluginHandlerContext["paseo"];

/**
 * A Codex session's context window, set per folder.
 *
 * Paseo does not let a plugin set Codex's `model_context_window` on a session. Codex itself reads a
 * `.codex/config.toml` from the session's directory, and every folder has its own directory, so
 * Folders writes the setting there. Codex only reads such a file in a directory the user trusts,
 * so Folders also lists the folder's directory as trusted in Codex's own config, inside a block it
 * marks as its own and never edits outside of. A restart of the session makes Codex read it again.
 */

const MARK = "# Written by Paseo Folders: this folder's Codex context window. Change it from the folder's menu.";
const BLOCK_START = "# >>> Paseo Folders: folders with their own Codex context window (managed, do not edit)";
const BLOCK_END = "# <<< Paseo Folders";
/** Codex compacts a conversation once it reaches this share of the window. */
const COMPACT_SHARE = 0.9;

function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

export interface ModelWindow {
  /** What Codex uses when nothing is set. */
  standard: number;
  /** The most the model takes. */
  max: number;
  /** The share of the window Codex leaves for the conversation, in percent. */
  usablePercent: number;
}

/** What Codex's own model list says about a model's window. Null when it does not know the model. */
export async function modelWindow(model: string | null): Promise<ModelWindow | null> {
  if (!model) return null;
  try {
    const cache = JSON.parse(await readFile(join(codexHome(), "models_cache.json"), "utf8")) as { models?: Record<string, unknown>[] };
    const entry = (cache.models ?? []).find((item) => item.slug === model);
    if (!entry || typeof entry.context_window !== "number") return null;
    return {
      standard: entry.context_window,
      max: typeof entry.max_context_window === "number" ? entry.max_context_window : entry.context_window,
      usablePercent: typeof entry.effective_context_window_percent === "number" ? entry.effective_context_window_percent : 100,
    };
  } catch {
    return null;
  }
}

/** Only a folder with a directory of its own can carry the setting; a shared one would change other sessions. */
export function ownsDirectory(store: Store, folder: Folder): boolean {
  return !folder.adopted && folder.path.startsWith(join(store.root, "folders") + sep);
}

function folderConfig(folder: Folder): string {
  return join(folder.path, ".codex", "config.toml");
}

/** The window set for a folder, or null for Codex's own. */
export async function readFolderWindow(folder: Folder): Promise<number | null> {
  try {
    const text = await readFile(folderConfig(folder), "utf8");
    if (!text.startsWith(MARK)) return null;
    const match = /^model_context_window\s*=\s*(\d+)/m.exec(text);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function writeFolderWindow(folder: Folder, tokens: number | null): Promise<void> {
  const path = folderConfig(folder);
  let existing: string | null = null;
  try {
    existing = await readFile(path, "utf8");
  } catch {
    existing = null;
  }
  if (existing !== null && !existing.startsWith(MARK)) {
    throw new Error(`${path} already exists and was not written by Folders, so it was left alone.`);
  }
  if (tokens === null) {
    await rm(path, { force: true });
    await rmdir(join(folder.path, ".codex")).catch(() => undefined);
    return;
  }
  await mkdir(join(folder.path, ".codex"), { recursive: true });
  const text = [MARK, `model_context_window = ${tokens}`, `model_auto_compact_token_limit = ${Math.floor(tokens * COMPACT_SHARE)}`, ""].join("\n");
  await writeFile(path, text, "utf8");
}

function tomlKey(path: string): string {
  return `[projects.${JSON.stringify(path)}]`;
}

/**
 * Adds or removes a folder's directory in Folders' block of Codex's config. A directory Codex's
 * config already lists anywhere else is left to that entry: a second one would make the file invalid.
 */
let queue: Promise<unknown> = Promise.resolve();

/** One change to Codex's config at a time, so two never undo each other. */
function setTrusted(path: string, trusted: boolean): Promise<void> {
  const run = queue.then(() => writeTrusted(path, trusted));
  queue = run.catch(() => undefined);
  return run;
}

async function writeTrusted(path: string, trusted: boolean): Promise<void> {
  // A config that is a link (kept with dotfiles, say) is written where it points, and stays a link.
  const file = await realpath(join(codexHome(), "config.toml")).catch(() => join(codexHome(), "config.toml"));
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const start = text.indexOf(BLOCK_START);
  const end = start >= 0 ? text.indexOf(BLOCK_END, start) : -1;
  if (start >= 0 && end < 0) throw new Error(`Codex's config (${file}) has the start of Folders' block but not its end, so it was left alone.`);
  const before = start >= 0 ? text.slice(0, start) : text;
  const after = start >= 0 ? text.slice(end + BLOCK_END.length) : "";
  const inner = start >= 0 ? text.slice(start + BLOCK_START.length, end) : "";

  const key = tomlKey(path);
  if ((before + after).includes(key)) return;
  const paths = new Set<string>();
  for (const match of inner.matchAll(/^\[projects\.("(?:[^"\\]|\\.)*")\]$/gm)) paths.add(JSON.parse(match[1]) as string);
  const had = paths.has(path);
  if (trusted === had) return;
  if (trusted) paths.add(path);
  else paths.delete(path);

  const block = paths.size
    ? [BLOCK_START, ...[...paths].sort().flatMap((item) => [tomlKey(item), `trust_level = "trusted"`]), BLOCK_END].join("\n")
    : "";
  const head = before.replace(/\n+$/, "");
  const tail = after.replace(/^\n+/, "");
  const next = [head, block, tail].filter(Boolean).join("\n\n") + "\n";

  await mkdir(codexHome(), { recursive: true });
  let mode = 0o600;
  try {
    mode = (await stat(file)).mode & 0o777;
    await copyFile(file, `${file}.folders-backup`);
  } catch {
    // no config yet
  }
  const tmp = `${file}.folders-tmp`;
  await writeFile(tmp, next, { encoding: "utf8", mode });
  await rename(tmp, file);
}

export interface ContextInfo {
  /** The window set on the folder, or null for Codex's own. */
  tokens: number | null;
  model: string | null;
  window: ModelWindow | null;
  /** What the running session reports it has, after Codex's reserve. */
  current: number | null;
  working: boolean;
}

export async function contextInfo(store: Store, paseo: PaseoApi, folderId: string): Promise<ContextInfo> {
  const folder = store.get(folderId);
  if (!ownsDirectory(store, folder)) throw new Error("This conversation shares its directory with other sessions, so its context length cannot be set on its own.");
  const agent = folder.agentId ? (await paseo.agents.ref(folder.agentId).refresh().catch(() => null))?.agent ?? null : null;
  if (agent && agent.provider !== "codex") throw new Error("Context length can only be set for Codex sessions.");
  return {
    tokens: await readFolderWindow(folder),
    model: agent?.model ?? null,
    window: await modelWindow(agent?.model ?? null),
    current: agent?.lastUsage?.contextWindowMaxTokens ?? null,
    working: agent?.status === "running" || agent?.status === "initializing",
  };
}

export async function setContext(
  store: Store,
  paseo: PaseoApi,
  input: { folderId: string; tokens: number | null; restart: boolean },
): Promise<{ restarted: boolean }> {
  const info = await contextInfo(store, paseo, input.folderId);
  const folder = store.get(input.folderId);
  if (input.tokens !== null) {
    if (!Number.isInteger(input.tokens) || input.tokens < 16_000) throw new Error("Choose at least 16K tokens.");
    if (info.window && input.tokens > info.window.max) throw new Error(`${info.model} takes at most ${Math.round(info.window.max / 1000)}K tokens.`);
  }
  await writeFolderWindow(folder, input.tokens);
  await setTrusted(folder.path, input.tokens !== null);
  if (!input.restart || !folder.agentId) return { restarted: false };
  // A session Paseo put to sleep reads the new setting when it wakes up; there is nothing to restart.
  const agent = (await paseo.agents.ref(folder.agentId).refresh().catch(() => null))?.agent ?? null;
  if (!agent || agent.status === "closed") return { restarted: false };
  try {
    await paseo.agents.ref(folder.agentId).reload();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Saved, but the session could not be restarted (${reason}). It takes effect the next time the session starts.`);
  }
  return { restarted: true };
}

/** Forgets a folder whose directory is going away. */
export async function forgetContext(folder: Folder): Promise<void> {
  await setTrusted(folder.path, false).catch((error) => console.error("[folders] could not update Codex's trusted folders", error));
}
