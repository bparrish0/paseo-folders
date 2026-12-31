import type { PluginClientContext } from "@getpaseo/plugin/client";
import { setLayoutSource } from "./client/data";
import { FolderDefaults } from "./client/defaults";
import { QuickChatItem, setQuickStarter, startQuickChat } from "./client/quick";
import { FoldersSettings } from "./client/settings";
import { FoldersSidebar } from "./client/sidebar";
import { quickCreate } from "./shared/contracts";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export default function contribute(client: PluginClientContext) {
  setLayoutSource((workspaceId) => client.workspaceLayout(workspaceId));

  setQuickStarter(async (provider) => {
    const { agentId } = await client.rpc(quickCreate, { provider });
    // This app hears about the new session a moment after the host makes it.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const composer = client.composers({ agentId })[0];
      if (composer) return composer.focus();
      await pause(150);
    }
    throw new Error("The quick chat was started, but this app has not shown it yet. It is under Unfiled.");
  });

  const removers = [
    client.addSidebarView({
      id: "folders",
      title: "Folders",
      description: "A tree of folders with one conversation in each.",
      Component: FoldersSidebar,
    }),
    client.addSidebarHeaderItem({ id: "quick-chat", title: "Quick chat", Component: QuickChatItem }),
    client.addCommandCenterItem({
      id: "quick-chat",
      title: "Quick chat",
      icon: "MessageCirclePlus",
      context: "global",
      onSelect: () => startQuickChat(),
    }),
    client.addCommandCenterItem({
      id: "toggle-folders",
      title: "Show or hide Folders in the sidebar",
      icon: "FolderTree",
      context: "global",
      onSelect: () => client.sidebarView.toggle("folders"),
    }),
    client.addSettingsScreen({ id: "folders", title: "Folders", icon: "FolderTree", Component: FoldersSettings }),
    client.addComposerItem({ id: "folder-defaults", Component: FolderDefaults }),
  ];
  return () => {
    for (const remove of removers) remove();
    setLayoutSource(null);
    setQuickStarter(null);
  };
}
