import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { sharedGet, sharedImport, sharedSet, type Defaults } from "../shared/contracts";
import { hostSettings } from "../shared/settings";
import { TREE_KEY, describeDefaults } from "./data";
import { DefaultsEditor } from "./dialogs";
import { Body, Button, ErrorText, Input, Radio, Row } from "./parts";

const SHARED_KEY = ["paseo-folders", "shared"] as const;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function FoldersSettings({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(hostSettings);
  const client = useQueryClient();
  const toast = useToast();
  const getShared = useRpc(sharedGet);
  const setShared = useRpc(sharedSet);
  const importShared = useRpc(sharedImport);

  const values = settings.status === "ready" ? settings.values : null;
  const [root, setRoot] = useState<string | null>(null);
  const [quickChoosing, setQuickChoosing] = useState(false);
  const [text, setText] = useState<string | null>(null);
  /** The quick chat agent being edited. Undefined: showing what is saved. */
  const [quick, setQuick] = useState<Defaults | null | undefined>(undefined);

  const shared = useQuery({ queryKey: SHARED_KEY, queryFn: () => getShared({}) });
  useEffect(() => {
    if (shared.data && text === null) setText(shared.data.text);
  }, [shared.data, text]);

  const save = async (patch: Partial<NonNullable<typeof values>>) => {
    if (settings.status !== "ready") return;
    const ok = await settings.save({ ...settings.values, ...patch }, settings.revision);
    if (!ok) toast.error(settings.saveError ?? "The setting could not be saved.");
    await client.invalidateQueries({ queryKey: TREE_KEY });
    await client.invalidateQueries({ queryKey: SHARED_KEY });
  };

  const saveText = useMutation({
    mutationFn: () => setShared({ text: text ?? "" }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: SHARED_KEY });
      toast.show("Shared instructions saved");
    },
  });
  const bringIn = useMutation({
    mutationFn: (path: string) => importShared({ path }),
    onSuccess: (result) => {
      setText(result.text);
      toast.show("Copied in. Review it, then save.");
    },
  });

  if (!values) {
    return (
      <View>
        <Body theme={theme} muted>{settings.status === "loading" ? "Loading…" : `Settings could not load: ${"error" in settings ? settings.error : ""}`}</Body>
      </View>
    );
  }

  const rootValue = root ?? values.root;
  const rootDirty = rootValue.trim() !== values.root && rootValue.trim().length > 0;
  const textDirty = text !== null && shared.data ? text !== shared.data.text : false;
  const quickValue = quick === undefined ? values.quickChat : quick;
  const quickPinned = quick !== undefined ? quick !== null || quickChoosing : values.quickChat !== null;
  const quickDirty = quick !== undefined && quick !== null && JSON.stringify(quick) !== JSON.stringify(values.quickChat);

  return (
    <View style={{ gap: layout.compact ? 16 : 24 }}>
      <SettingsSection title="Where folders live">
        <View style={{ gap: 8 }}>
          <Body theme={theme} muted>
            Every folder you make is created inside this one, on the computer that runs Paseo. You never pick a location again.
          </Body>
          <Input theme={theme} value={rootValue} onChangeText={setRoot} placeholder="~/Paseo" mono />
          <Row>
            <Button theme={theme} kind="primary" title={settings.saving ? "Saving…" : "Save"} disabled={!rootDirty || settings.saving} onPress={() => void save({ root: rootValue.trim() }).then(() => setRoot(null))} />
            {rootDirty ? <Body theme={theme} muted>Changing this opens a different tree. Nothing is moved or deleted.</Body> : null}
          </Row>
        </View>
      </SettingsSection>

      <SettingsSection title="Quick chats">
        <View style={{ gap: 8 }}>
          <Body theme={theme} muted>
            Quick chat, at the top of the sidebar, starts a conversation that is in no folder. It is listed under Unfiled and can be put in a folder later. The arrow beside it picks a different agent for one chat.
          </Body>
          <Radio
            theme={theme}
            selected={!quickPinned}
            title="Start with the agent I used last"
            hint="The agent, model, thinking level and mode of the session you most recently wrote in."
            onPress={() => {
              setQuickChoosing(false);
              setQuick(undefined);
              if (values.quickChat) void save({ quickChat: null });
            }}
          />
          <Radio
            theme={theme}
            selected={quickPinned}
            title="Always start with the same agent"
            hint={values.quickChat ? describeDefaults(values.quickChat) : undefined}
            onPress={() => {
              setQuickChoosing(true);
              if (quick === undefined) setQuick(values.quickChat);
            }}
          />
          {quickPinned ? (
            <View style={{ gap: 8 }}>
              <DefaultsEditor theme={theme} value={quickValue ?? null} onChange={setQuick} />
              <Row>
                <Button theme={theme} kind="primary" title={settings.saving ? "Saving…" : "Save"} disabled={!quickDirty || settings.saving} onPress={() => (quick ? void save({ quickChat: quick }).then(() => setQuick(undefined)) : undefined)} />
              </Row>
            </View>
          ) : null}
        </View>
      </SettingsSection>

      <SettingsSection title="Shared instructions">
        <View style={{ gap: 10 }}>
          <Body theme={theme} muted>
            Instructions for every session, whichever agent runs it. A folder can opt out with its “Shared instructions” checkbox.
          </Body>
          <SettingsSwitch
            label="Deliver shared instructions"
            hint="Off: Folders adds only each folder's own instructions, and nothing changes for sessions outside folders. On: every session on this host also gets the text below. If you copy text in from an agent's own file, empty that file before you turn this on, or the agent gets it twice."
            value={values.deliverShared}
            onValueChange={(deliverShared) => void save({ deliverShared })}
          />
          <Input theme={theme} value={text ?? ""} onChangeText={setText} placeholder="Instructions every session should get" multiline minHeight={260} mono />
          <ErrorText theme={theme}>{saveText.error ? message(saveText.error) : bringIn.error ? message(bringIn.error) : shared.error ? message(shared.error) : null}</ErrorText>
          <Row wrap>
            <Button theme={theme} kind="primary" title={saveText.isPending ? "Saving…" : "Save"} disabled={!textDirty || saveText.isPending} onPress={() => saveText.mutate()} />
            {(shared.data?.sources ?? []).map((source) => (
              <Button key={source.path} theme={theme} title={`Copy from ${source.label}`} disabled={bringIn.isPending} onPress={() => bringIn.mutate(source.path)} />
            ))}
          </Row>
          {shared.data?.sources.length ? (
            <Body theme={theme} muted>{`Copying replaces the text above and leaves the original file as it is: ${shared.data.sources.map((source) => source.path).join(", ")}`}</Body>
          ) : null}
          {shared.data ? <Body theme={theme} muted selectable>Saved in {shared.data.path}</Body> : null}
        </View>
      </SettingsSection>
    </View>
  );
}
