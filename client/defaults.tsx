import { useComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import { indexTree, readActive, resolveDefaults, subscribeActive } from "./data";

/** Folder defaults already given to a new-session composer in this app session. */
const applied = new Set<string>();

let version = 0;
subscribeActive(() => {
  version += 1;
});

/**
 * Sets a folder's agent, model, thinking level and options on the composer of its not-yet-started
 * session. It draws nothing. After that the choices are the user's; it never overrides them.
 */
export function FolderDefaults(_props: PluginComposerItemProps) {
  const composer = useComposer();
  const seen = useSyncExternalStore(subscribeActive, () => version);

  useEffect(() => {
    if (composer.context !== "draft") return;
    const { workspaceId, tree } = readActive();
    if (!workspaceId || !tree) return;
    const index = indexTree(tree.folders);
    const folder = index.byWorkspace.get(workspaceId);
    if (!folder || folder.agentId) return;
    const { defaults } = resolveDefaults(index, folder.id);
    if (!defaults) return;
    // Once per folder and default: a default changed in the folder's settings reaches an open draft.
    const key = `${workspaceId}:${JSON.stringify(defaults)}`;
    if (applied.has(key)) return;
    applied.add(key);
    void (async () => {
      try {
        if (composer.agent.provider !== defaults.provider) await composer.setProvider(defaults.provider);
        if (defaults.model) await composer.setModel(defaults.model);
        if (defaults.thinkingOptionId) await composer.setThinking(defaults.thinkingOptionId);
        if (defaults.modeId) await composer.setMode(defaults.modeId);
        if (Object.keys(defaults.options).length) await composer.setOptions(defaults.options);
      } catch (error) {
        console.warn("[folders] could not apply the folder's defaults", error);
      }
    })();
    // The composer object changes with every keystroke; the workspace on screen is what matters.
  }, [seen, composer.context]);

  return null;
}
