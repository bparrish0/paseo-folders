import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Folder, Tree } from "../shared/contracts";

/**
 * The folder tree lives in the root folder itself, not in plugin storage, so it survives removing
 * the plugin. Directories on disk never move; the tree is only this record.
 */
export interface State {
  version: 1;
  revision: number;
  /** Paseo project every folder workspace belongs to. */
  projectId: string | null;
  folders: Record<string, Folder>;
  /** Symlinks Folders created: link path -> target. Only these are ever removed. */
  links: Record<string, string>;
  /** Pinned folders by id and pinned sessions by agent id. */
  pins: { folders: string[]; agents: string[]; order: string[] | null };
}

export const META_DIR = ".paseo-folders";

export function expandHome(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "~") return homedir();
  if (/^~[\\/]/.test(trimmed)) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

function emptyState(): State {
  return { version: 1, revision: 0, projectId: null, folders: {}, links: {}, pins: { folders: [], agents: [], order: null } };
}

export class Store {
  root = "";
  state: State = emptyState();
  private listeners = new Set<(revision: number) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private loaded = false;

  get metaDir(): string {
    return join(this.root, META_DIR);
  }
  get statePath(): string {
    return join(this.metaDir, "state.json");
  }
  get sharedPath(): string {
    return join(this.metaDir, "shared-instructions.md");
  }

  /** Reads the state of `root`. A root with no state file is an empty tree; nothing is created. */
  async load(rootSetting: string): Promise<void> {
    const root = expandHome(rootSetting);
    if (this.loaded && root === this.root) return;
    this.root = root;
    this.state = emptyState();
    try {
      const raw = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<State>;
      if (raw && typeof raw === "object" && raw.folders) {
        this.state = { ...emptyState(), ...raw, folders: raw.folders, links: raw.links ?? {}, pins: { folders: raw.pins?.folders ?? [], agents: raw.pins?.agents ?? [], order: raw.pins?.order ?? null } };
        // Trees saved before quick chats existed have no such flag.
        for (const folder of Object.values(this.state.folders)) folder.quick ??= false;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // A state file that exists but cannot be read must not be overwritten by an empty tree.
        throw new Error(`Folders could not read ${this.statePath}: ${String(error)}`);
      }
    }
    this.loaded = true;
    this.emit();
  }

  /** Runs one change at a time, saves, and tells subscribers. */
  mutate<T>(change: (state: State) => Promise<T> | T): Promise<T> {
    const run = this.queue.then(async () => {
      const result = await change(this.state);
      this.state.revision += 1;
      await this.save();
      this.emit();
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async save(): Promise<void> {
    await mkdir(this.metaDir, { recursive: true });
    const path = this.statePath;
    try {
      await copyFile(path, `${path}.prev`);
    } catch {
      // first save
    }
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2), "utf8");
    await rename(tmp, path);
  }

  subscribe(listener: (revision: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Tells subscribers to look again when something outside the tree changed, such as a new session. */
  poke(): void {
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state.revision);
      } catch (error) {
        console.error("[folders] listener failed", error);
      }
    }
  }

  async readShared(): Promise<string> {
    try {
      return await readFile(this.sharedPath, "utf8");
    } catch {
      return "";
    }
  }

  async writeShared(text: string): Promise<void> {
    await mkdir(this.metaDir, { recursive: true });
    await writeFile(this.sharedPath, text, "utf8");
  }

  // ---- read helpers -------------------------------------------------------------------------

  get(id: string): Folder {
    const folder = this.state.folders[id];
    if (!folder) throw new Error("That folder no longer exists.");
    return folder;
  }

  /** Folders in the tree. Quick chats are in no folder, so they are nobody's children. */
  children(parentId: string | null, includeArchived = true): Folder[] {
    return Object.values(this.state.folders)
      .filter((folder) => !folder.quick && folder.parentId === parentId && (includeArchived || !folder.archivedAt))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  }

  /** Root first, the folder itself last. */
  ancestry(id: string): Folder[] {
    const chain: Folder[] = [];
    const seen = new Set<string>();
    let current: Folder | undefined = this.state.folders[id];
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.unshift(current);
      current = current.parentId ? this.state.folders[current.parentId] : undefined;
    }
    return chain;
  }

  descendants(id: string): Folder[] {
    const out: Folder[] = [];
    const walk = (parentId: string) => {
      for (const child of this.children(parentId)) {
        out.push(child);
        walk(child.id);
      }
    };
    walk(id);
    return out;
  }

  treePath(id: string): string {
    return this.ancestry(id)
      .map((folder) => folder.name)
      .join(" › ");
  }

  byWorkspace(workspaceId: string | null | undefined): Folder | null {
    if (!workspaceId) return null;
    // Adopted folders share a workspace with other sessions, so a workspace only identifies an owned folder.
    return (
      Object.values(this.state.folders).find(
        (folder) => folder.workspaceId === workspaceId && !folder.adopted,
      ) ?? null
    );
  }

  byAgent(agentId: string | null | undefined): Folder | null {
    if (!agentId) return null;
    return (
      Object.values(this.state.folders).find(
        (folder) =>
          folder.agentId === agentId || folder.earlier.some((entry) => entry.agentId === agentId),
      ) ?? null
    );
  }

  snapshot(deliverShared: boolean, sharedLength: number): Tree {
    return {
      revision: this.state.revision,
      root: this.root,
      projectId: this.state.projectId,
      folders: Object.values(this.state.folders),
      deliverShared,
      sharedLength,
      pins: { folders: [...this.state.pins.folders], agents: [...this.state.pins.agents] },
    };
  }
}
