import { usePaseo, type PluginPopoverProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

// The sidebar item is not handed the plugin's RPC and composers, so the entry shares a starter.

type Starter = (provider: string | null) => Promise<void>;
let starter: Starter | null = null;

export function setQuickStarter(next: Starter | null): void {
  starter = next;
}

/** Starts a quick chat and puts the cursor in it. */
export function startQuickChat(provider: string | null = null): Promise<void> {
  if (!starter) return Promise.reject(new Error("Folders is still starting."));
  return starter(provider);
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "Quick chat with…": one row per agent that is ready on the host. */
function AgentChoices({ theme, close }: PluginPopoverProps) {
  const c = theme.colors;
  const paseo = usePaseo();
  const toast = useToast();
  const providers = useQuery({ queryKey: ["paseo-folders", "providers"], queryFn: () => paseo.providers.snapshot(), staleTime: 60_000 });
  const ready = (providers.data?.entries ?? []).filter((entry) => entry.status === "ready" && entry.enabled !== false);
  return (
    <View style={{ padding: 8, gap: 2, minWidth: 220 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 11, letterSpacing: 0.4, textTransform: "uppercase", paddingHorizontal: 8, paddingVertical: 6 }}>Quick chat with</Text>
      {providers.isLoading ? <Text style={{ color: c.foregroundMuted, fontSize: 13, padding: 8 }}>Loading…</Text> : null}
      {providers.error ? <Text style={{ color: c.statusDanger, fontSize: 13, padding: 8 }}>{failure(providers.error)}</Text> : null}
      {ready.map((entry) => (
        <Pressable
          key={entry.provider}
          accessibilityRole="button"
          accessibilityLabel={`Quick chat with ${entry.label ?? entry.provider}`}
          onPress={() => {
            close();
            startQuickChat(entry.provider).catch((error) => toast.error(failure(error)));
          }}
          style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 38, paddingHorizontal: 8, borderRadius: 6 }}
        >
          <ProviderIcon provider={entry.provider} size={15} color={c.foreground} />
          <Text style={{ color: c.foreground, fontSize: 14 }}>{entry.label ?? entry.provider}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/** The row at the top of the sidebar. A press starts a chat; the arrow picks the agent first. */
export function QuickChatItem({ theme, openPopover }: PluginSidebarItemProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const start = () => {
    if (busy) return;
    setBusy(true);
    startQuickChat()
      .catch((error) => toast.error(failure(error)))
      .finally(() => setBusy(false));
  };
  return (
    <SidebarRow
      icon="MessageCirclePlus"
      label={busy ? "Starting a chat…" : undefined}
      onPress={start}
      trailing={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Quick chat with a different agent"
          onPress={() => openPopover(AgentChoices)}
          hitSlop={6}
          style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6 }}
        >
          <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      }
    />
  );
}
