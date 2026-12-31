import { join } from "node:path";
import type { Defaults, Folder, Layer } from "../shared/contracts";
import { FOLDER_META } from "./layout";
import type { Store } from "./store";

export interface ComposeInput {
  store: Store;
  /** Null for a session that is in no folder. */
  folder: Folder | null;
  sharedText: string;
  deliverShared: boolean;
}

/**
 * What a session is told, in order: shared instructions, then each folder from the top of the
 * tree down to the session's own, then where the folder sits.
 *
 * - A folder with "folders above" unchecked cuts off everything above it, for itself and for the
 *   folders under it.
 * - Shared instructions are left out when the folder, or any folder it still inherits from, has
 *   "shared instructions" unchecked.
 */
export function composeLayers({ store, folder, sharedText, deliverShared }: ComposeInput): Layer[] {
  const layers: Layer[] = [];
  const chain = folder ? store.ancestry(folder.id) : [];

  // Walk up from the folder until one stops inheriting.
  let cut = 0;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    if (!chain[index].inheritParents) {
      cut = index;
      break;
    }
  }
  const included = chain.slice(cut);
  const sharedBlocker = included.find((item) => !item.includeShared) ?? null;

  let sharedReason = "";
  if (!deliverShared) sharedReason = "Switched off in Settings, Plugins, Folders.";
  else if (sharedBlocker) sharedReason = `Switched off on "${sharedBlocker.name}".`;
  else if (!sharedText.trim()) sharedReason = "The shared instructions are empty.";
  layers.push({
    kind: "shared",
    title: "Shared instructions",
    text: sharedText.trim(),
    active: sharedReason === "",
    reason: sharedReason,
  });

  chain.forEach((item, index) => {
    if (item.quick) return;
    const text = item.instructions.trim();
    const cutOff = index < cut;
    let reason = "";
    if (cutOff) reason = `"${chain[cut].name}" does not use the folders above it.`;
    else if (!text) reason = "No instructions written for this folder.";
    layers.push({
      kind: "folder",
      title: store.treePath(item.id),
      text,
      active: reason === "",
      reason,
    });
  });

  if (folder) {
    layers.push({ kind: "location", title: folder.quick ? "About this quick chat" : "Where the folder sits", text: locationNote(store, folder), active: true, reason: "" });
  }
  return layers;
}

function locationNote(store: Store, folder: Folder): string {
  if (folder.quick) {
    return `This is a quick chat that has not been put in a folder. Its own directory, for any files it needs, is ${folder.path}.`;
  }
  const lines = [`You are working in the folder "${store.treePath(folder.id)}". Its directory is ${folder.path}.`];
  if (folder.adopted) {
    lines.push(`This directory is shared with other sessions; it is not only this folder's.`);
  } else {
    lines.push(
      `Folders are arranged in a tree that does not match the directories on disk. ${join(folder.path, FOLDER_META, "location.md")} is kept current and lists the real paths of the parent folder and the subfolders; read it when you need files from a related folder.`,
    );
    if (folder.forkOf) {
      const source = store.state.folders[folder.forkOf];
      lines.push(
        `This session was forked from the conversation in "${source ? store.treePath(source.id) : "another folder"}". The conversation up to the fork is saved in ${join(folder.path, FOLDER_META, "fork-transcript.md")}.`,
      );
    }
  }
  return lines.join(" ");
}

/** One block of text for the provider, or an empty string when there is nothing to add. */
export function renderInstructions(layers: Layer[]): string {
  const parts: string[] = [];
  for (const layer of layers) {
    if (!layer.active || !layer.text) continue;
    if (layer.kind === "shared") parts.push(`# Shared instructions\n\n${layer.text}`);
    else if (layer.kind === "folder") parts.push(`# Instructions for the folder "${layer.title}"\n\n${layer.text}`);
    else parts.push(`# Folder location\n\n${layer.text}`);
  }
  return parts.join("\n\n");
}

/** The defaults a new session in this folder starts with: its own, else the nearest ancestor's. */
export function resolveDefaults(store: Store, folderId: string): { defaults: Defaults | null; from: string | null } {
  const chain = store.ancestry(folderId);
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const defaults = chain[index].defaults;
    if (defaults) return { defaults, from: chain[index].name };
  }
  return { defaults: null, from: null };
}
