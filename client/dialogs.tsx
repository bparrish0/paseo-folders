import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  contextGet,
  contextSet,
  folderAdopt,
  folderArchive,
  folderCaptureDefaults,
  folderCreate,
  folderFork,
  folderMove,
  folderPreview,
  folderStartOver,
  folderUnarchive,
  folderUpdate,
  quickDelete,
  quickDeletePreview,
  renameItem,
  treeGet,
  type Defaults,
  type Folder,
  type Tree,
} from "../shared/contracts";
import { TREE_KEY, UNFILED_KEY, describeDefaults, pathLabel, readActive, resolveDefaults, type Index } from "./data";
import { Body, Button, Check, ErrorText, Input, Label, MONO, Picker, Radio, Row, type Option, type Theme } from "./parts";

export type DialogState =
  | { type: "new"; parentId: string | null; fork: boolean; source?: { agentId: string; title: string } }
  | { type: "rename"; folderId: string | null; agentId: string | null; current: string }
  | { type: "actions"; folderId: string }
  | { type: "settings"; folderId: string }
  | { type: "move"; folderId: string }
  | { type: "adopt"; agentId: string; title: string }
  | { type: "delete-quick"; folderId: string; title: string }
  | { type: "archive"; folderId: string; busy: string[] }
  | { type: "context"; folderId: string; title: string }
  | null;

export interface DialogHost {
  theme: Theme;
  tree: Tree;
  index: Index;
  state: DialogState;
  setState(state: DialogState): void;
  /** Open a folder once it exists on this client. */
  /** `empty`: its conversation was just archived, so do not bring it back up. */
  openFolder(folderId: string, empty?: boolean): void;
  /** Open one of a folder's earlier conversations. */
  openAgent(agentId: string): void;
  /** Reload the session lists (Recents, Unfiled) after something changed a session's name. */
  refreshLists(): Promise<void>;
}

function useRefresh() {
  const client = useQueryClient();
  return async () => {
    void client.invalidateQueries({ queryKey: UNFILED_KEY });
    await client.invalidateQueries({ queryKey: TREE_KEY });
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---- provider catalog ------------------------------------------------------------------------

interface Catalog {
  providers: Option[];
  models(provider: string): Option[];
  thinking(provider: string, model: string | null): Option[];
  modes(provider: string): Option[];
  defaultsFor(provider: string): Defaults;
}

function useCatalog(): Catalog | null {
  const paseo = usePaseo();
  const query = useQuery({
    queryKey: ["paseo-folders", "providers"],
    queryFn: () => paseo.providers.snapshot(),
    staleTime: 60_000,
  });
  return useMemo(() => {
    const entries = query.data?.entries;
    if (!entries) return null;
    const ready = entries.filter((entry) => entry.status === "ready" && entry.enabled !== false);
    const find = (provider: string) => ready.find((entry) => entry.provider === provider);
    return {
      providers: ready.map((entry) => ({ value: entry.provider, label: entry.label ?? entry.provider })),
      models: (provider) => (find(provider)?.models ?? []).map((model) => ({ value: model.id, label: model.label })),
      thinking: (provider, model) =>
        (find(provider)?.models?.find((item) => item.id === model)?.thinkingOptions ?? []).map((option) => ({
          value: option.id,
          label: option.label,
        })),
      modes: (provider) => (find(provider)?.modes ?? []).map((mode) => ({ value: mode.id, label: mode.label })),
      defaultsFor: (provider) => {
        const entry = find(provider);
        const model = entry?.models?.find((item) => item.isDefault) ?? entry?.models?.[0];
        return {
          provider,
          model: model?.id ?? null,
          modeId: entry?.defaultModeId ?? null,
          thinkingOptionId: model?.defaultThinkingOptionId ?? null,
          options: {},
        };
      },
    };
  }, [query.data]);
}

export function DefaultsEditor({ theme, value, onChange }: { theme: Theme; value: Defaults | null; onChange(value: Defaults): void }) {
  const catalog = useCatalog();
  if (!catalog) return <Body theme={theme} muted>Loading the agents on this host…</Body>;
  const provider = value?.provider ?? null;
  return (
    <View style={{ gap: 8 }}>
      <Picker theme={theme} title="Agent" value={provider} options={catalog.providers} placeholder="Choose" onChange={(next) => onChange(catalog.defaultsFor(next))} />
      {value && provider ? (
        <>
          <Picker
            theme={theme}
            title="Model"
            value={value.model}
            options={catalog.models(provider)}
            onChange={(model) => {
              const thinking = catalog.thinking(provider, model);
              const keep = thinking.some((option) => option.value === value.thinkingOptionId);
              onChange({ ...value, model, thinkingOptionId: keep ? value.thinkingOptionId : null });
            }}
          />
          {catalog.thinking(provider, value.model).length ? (
            <Picker theme={theme} title="Thinking" value={value.thinkingOptionId} options={catalog.thinking(provider, value.model)} placeholder="Model default" onChange={(thinkingOptionId) => onChange({ ...value, thinkingOptionId })} />
          ) : null}
          {catalog.modes(provider).length ? (
            <Picker theme={theme} title="Mode" value={value.modeId} options={catalog.modes(provider)} placeholder="Agent default" onChange={(modeId) => onChange({ ...value, modeId })} />
          ) : null}
          <OptionControls theme={theme} value={value} onChange={onChange} />
        </>
      ) : null}
    </View>
  );
}

/**
 * The extra settings the chosen agent and model offer, the ones Paseo shows beside its composer:
 * speed for Codex, fast mode for Claude, and so on. Which ones exist is the agent's to say.
 */
function OptionControls({ theme, value, onChange }: { theme: Theme; value: Defaults; onChange(value: Defaults): void }) {
  const paseo = usePaseo();
  const getTree = useRpc(treeGet);
  const tree = useQuery({ queryKey: TREE_KEY, queryFn: () => getTree({}), staleTime: 30_000 });
  const cwd = tree.data?.root ?? null;
  const query = useQuery({
    queryKey: ["paseo-folders", "controls", value.provider, value.model, value.modeId, value.thinkingOptionId, cwd],
    queryFn: () =>
      paseo.providers.listControls({
        provider: `${value.provider}/${value.model}`,
        cwd: cwd as string,
        ...(value.modeId ? { modeId: value.modeId } : {}),
        ...(value.thinkingOptionId ? { thinkingOptionId: value.thinkingOptionId } : {}),
      }),
    enabled: !!cwd && !!value.model,
    staleTime: 60_000,
  });
  const controls = query.data?.controls ?? [];
  const usual = (query.data?.options ?? {}) as Record<string, unknown>;

  // A choice the newly picked model does not offer would stop the session from starting.
  useEffect(() => {
    if (!query.data) return;
    const stale = controls.filter((control) => control.type === "select" && control.key in value.options && !control.choices.some((choice) => choice.value === value.options[control.key]));
    if (!stale.length) return;
    const options = { ...value.options };
    for (const control of stale) delete options[control.key];
    onChange({ ...value, options });
  }, [query.data, value]);

  if (!controls.length) return null;
  const set = (key: string, next: string | boolean) => onChange({ ...value, options: { ...value.options, [key]: next } });
  return (
    <>
      {controls.map((control) => {
        const current = control.key in value.options ? value.options[control.key] : usual[control.key];
        if (control.type === "select") {
          const chosen = typeof current === "string" ? current : control.defaultValue ?? null;
          return (
            <Picker
              key={control.key}
              theme={theme}
              title={control.label}
              value={chosen}
              options={control.choices.map((choice) => ({ value: choice.value, label: choice.label }))}
              placeholder="Agent default"
              onChange={(next) => set(control.key, next)}
            />
          );
        }
        if (control.type === "toggle") {
          return <Check key={control.key} theme={theme} value={current === true} onChange={(next) => set(control.key, next)} title={control.label} hint={control.description} />;
        }
        return null;
      })}
    </>
  );
}

// ---- new folder ------------------------------------------------------------------------------

function NewFolder({ host, parentId, startAsFork, source }: { host: DialogHost; parentId: string | null; startAsFork: boolean; source?: { agentId: string; title: string } }) {
  const { theme, index } = host;
  // A session in no folder forks into a new top-level folder.
  const parent = !source && parentId ? index.byId.get(parentId) ?? null : null;
  const canFork = !!parent?.agentId || !!source;
  const [name, setName] = useState("");
  const [fork, setFork] = useState(startAsFork && canFork);
  const [agentChoice, setAgentChoice] = useState<"same" | "folder-default" | "custom">("same");
  const [custom, setCustom] = useState<Defaults | null>(null);
  const [prompt, setPrompt] = useState("");
  const create = useRpc(folderCreate);
  const forkRpc = useRpc(folderFork);
  const refresh = useRefresh();
  const toast = useToast();
  const inherited = parent ? resolveDefaults(index, parent.id) : { defaults: null, from: null };

  const run = useMutation({
    mutationFn: async () => {
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Give the folder a name.");
      if (fork && (parent || source)) {
        if (agentChoice === "custom" && !custom) throw new Error("Choose an agent for the fork.");
        return forkRpc({
          sourceId: source ? null : parent?.id ?? null,
          sourceAgentId: source?.agentId ?? null,
          name: trimmed,
          agent: agentChoice === "custom" ? (custom as Defaults) : agentChoice,
          prompt,
        });
      }
      return create({ parentId, name: trimmed });
    },
    onSuccess: async (result) => {
      await refresh();
      const omitted = "omitted" in result && typeof result.omitted === "number" ? result.omitted : 0;
      if (omitted > 0) {
        toast.show(`Forked. The ${omitted} oldest messages were left out of the copy; the full conversation is saved in the folder.`, { durationMs: 6000 });
      }
      host.setState(null);
      host.openFolder(result.folder.id);
    },
  });
  const submit = () => {
    if (!run.isPending) run.mutate();
  };

  return (
    <Modal title={source ? `Fork “${source.title}”` : parent ? `New folder in ${parent.name}` : "New folder"} open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        {source ? <Body theme={theme} muted>A new top-level folder whose session starts with a copy of this conversation. That conversation carries on unchanged. You can move the folder afterwards.</Body> : null}
        <Input theme={theme} value={name} onChangeText={setName} placeholder="Folder name" autoFocus onSubmit={submit} />
        {parent ? (
          <View style={{ gap: 8 }}>
            <Radio theme={theme} selected={!fork} onPress={() => setFork(false)} title="Start fresh" hint={`An empty session. It gets the instructions of ${pathLabel(index, parent.id)}, and nothing from that conversation.`} />
            <Radio
              theme={theme}
              selected={fork}
              onPress={() => (canFork ? setFork(true) : undefined)}
              title="Fork the conversation"
              hint={canFork ? `The new session starts with a copy of the conversation in "${parent.name}". That conversation carries on unchanged.` : `"${parent.name}" has no conversation yet, so there is nothing to fork.`}
            />
          </View>
        ) : null}
        {fork ? (
          <View style={{ gap: 8 }}>
            <Label theme={theme}>Agent for the fork</Label>
            <Radio theme={theme} selected={agentChoice === "same"} onPress={() => setAgentChoice("same")} title="Same as that conversation" />
            {parent ? <Radio theme={theme} selected={agentChoice === "folder-default"} onPress={() => setAgentChoice("folder-default")} title="The folder default" hint={inherited.defaults ? describeDefaults(inherited.defaults) : "No default is set on these folders, so this is the same agent."} /> : null}
            <Radio theme={theme} selected={agentChoice === "custom"} onPress={() => setAgentChoice("custom")} title="A different agent" hint="Hand the conversation to another model." />
            {agentChoice === "custom" ? <DefaultsEditor theme={theme} value={custom} onChange={setCustom} /> : null}
            <Label theme={theme}>First message (optional)</Label>
            <Input theme={theme} value={prompt} onChangeText={setPrompt} placeholder="What should the fork do? Leave empty to just have it read the conversation." multiline minHeight={70} />
          </View>
        ) : null}
        <ErrorText theme={theme}>{run.error ? message(run.error) : null}</ErrorText>
        <Row>
          <Button theme={theme} kind="primary" title={run.isPending ? (fork ? "Forking…" : "Creating…") : fork ? "Fork" : "Create"} disabled={run.isPending} onPress={submit} />
          <Button theme={theme} title="Cancel" onPress={() => host.setState(null)} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

// ---- rename ----------------------------------------------------------------------------------

function Rename({ host, folderId, agentId, current }: { host: DialogHost; folderId: string | null; agentId: string | null; current: string }) {
  const { theme } = host;
  const rename = useRpc(renameItem);
  const refresh = useRefresh();
  const [name, setName] = useState(current);
  const run = useMutation({
    mutationFn: () => rename({ folderId, agentId, name: name.trim() }),
    onSuccess: async () => {
      void host.refreshLists();
      await refresh();
      host.setState(null);
    },
  });
  const submit = () => {
    if (name.trim() && name.trim() !== current && !run.isPending) run.mutate();
  };
  return (
    <Modal title={`Rename “${current}”`} open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        <Input theme={theme} value={name} onChangeText={setName} placeholder="Name" autoFocus onSubmit={submit} />
        <ErrorText theme={theme}>{run.error ? message(run.error) : null}</ErrorText>
        <Row>
          <Button theme={theme} kind="primary" title={run.isPending ? "Renaming…" : "Rename"} disabled={!name.trim() || name.trim() === current || run.isPending} onPress={submit} />
          <Button theme={theme} title="Cancel" onPress={() => host.setState(null)} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

// ---- actions ---------------------------------------------------------------------------------

function ActionRow({ theme, icon, title, hint, onPress, danger }: { theme: Theme; icon: string; title: string; hint?: string; onPress(): void; danger?: boolean }) {
  return (
    <View style={{ gap: 2 }}>
      <Button theme={theme} icon={icon} title={title} kind={danger ? "danger" : "plain"} onPress={onPress} />
      {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17, paddingHorizontal: 2 }}>{hint}</Text> : null}
    </View>
  );
}

function Actions({ host, folder }: { host: DialogHost; folder: Folder }) {
  const { theme } = host;
  const unarchive = useRpc(folderUnarchive);
  const startOverRpc = useRpc(folderStartOver);
  const archive = useRpc(folderArchive);
  const refresh = useRefresh();
  const toast = useToast();
  const go = (state: DialogState) => host.setState(state);

  const restore = useMutation({
    mutationFn: () => unarchive({ id: folder.id }),
    onSuccess: async () => {
      await refresh();
      host.setState(null);
      toast.show(`"${folder.name}" is back in the tree. Its session wakes up when you message it.`, { durationMs: 5000 });
    },
    onError: (error) => toast.error(message(error)),
  });
  const restart = useMutation({
    mutationFn: () => startOverRpc({ id: folder.id }),
    onSuccess: async () => {
      await refresh();
      host.setState(null);
      host.openFolder(folder.id, true);
    },
    onError: (error) => toast.error(message(error)),
  });
  const hide = useMutation({
    mutationFn: () => archive({ id: folder.id, force: false }),
    onSuccess: async (result) => {
      if (result.busy.length) return host.setState({ type: "archive", folderId: folder.id, busy: result.busy });
      await refresh();
      host.setState(null);
    },
    onError: (error) => toast.error(message(error)),
  });

  return (
    <Modal title={folder.name} open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        {folder.archivedAt ? (
          <ActionRow theme={theme} icon="ArchiveRestore" title={restore.isPending ? "Restoring…" : "Unarchive"} hint="Shows this folder again, with the folders above it and the subfolders archived with it." onPress={() => restore.mutate()} />
        ) : (
          <>
            <ActionRow theme={theme} icon="FolderPlus" title="New subfolder" hint="An empty session under this folder." onPress={() => go({ type: "new", parentId: folder.id, fork: false })} />
            {folder.agentId ? <ActionRow theme={theme} icon="GitFork" title="Fork into a subfolder" hint="A new session that starts with a copy of this conversation." onPress={() => go({ type: "new", parentId: folder.id, fork: true })} /> : null}
            <ActionRow theme={theme} icon="Settings2" title="Folder settings" hint="Name, instructions, and the agent new sessions start with." onPress={() => go({ type: "settings", folderId: folder.id })} />
            <ActionRow theme={theme} icon="FolderInput" title="Move to…" onPress={() => go({ type: "move", folderId: folder.id })} />
            {folder.agentId && !folder.adopted ? <ActionRow theme={theme} icon="RotateCcw" title={restart.isPending ? "Starting over…" : "Start over"} hint="Archives this conversation and leaves the folder ready for a new one. The old one stays under Earlier conversations." onPress={() => restart.mutate()} /> : null}
            <ActionRow theme={theme} icon="Archive" title={hide.isPending ? "Archiving…" : "Archive"} hint="Hides this folder and everything under it. Nothing on disk changes." onPress={() => hide.mutate()} danger />
          </>
        )}
      </Modal.Content>
    </Modal>
  );
}

function ConfirmArchive({ host, folder, busy }: { host: DialogHost; folder: Folder; busy: string[] }) {
  const { theme } = host;
  const archive = useRpc(folderArchive);
  const refresh = useRefresh();
  const run = useMutation({
    mutationFn: () => archive({ id: folder.id, force: true }),
    onSuccess: async () => {
      await refresh();
      host.setState(null);
    },
  });
  return (
    <Modal title={`Archive ${folder.name}?`} open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        <Body theme={theme}>
          {busy.length === 1 ? `An agent is still working in "${busy[0]}".` : `Agents are still working in: ${busy.join(", ")}.`} Archiving stops them.
        </Body>
        <ErrorText theme={theme}>{run.error ? message(run.error) : null}</ErrorText>
        <Row>
          <Button theme={theme} kind="danger" title={run.isPending ? "Archiving…" : "Stop and archive"} disabled={run.isPending} onPress={() => run.mutate()} />
          <Button theme={theme} title="Cancel" onPress={() => host.setState(null)} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

// ---- pick a destination ----------------------------------------------------------------------

function Destinations({ host, exclude, onPick, pending }: { host: DialogHost; exclude: string | null; onPick(parentId: string | null): void; pending: boolean }) {
  const { theme, index } = host;
  const c = theme.colors;
  const rows: { folder: Folder; depth: number }[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of index.children.get(parentId) ?? []) {
      if (folder.archivedAt || folder.id === exclude) continue;
      rows.push({ folder, depth });
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  const row = (key: string, label: string, depth: number, parentId: string | null) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={`Move to ${label}`}
      disabled={pending}
      onPress={() => onPick(parentId)}
      style={{ minHeight: 34, justifyContent: "center", paddingLeft: 12 + depth * 16, paddingRight: 12, borderRadius: 6, backgroundColor: c.surface1 }}
    >
      <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={{ gap: 4 }}>
      {row("__top", "Top level", 0, null)}
      {rows.map(({ folder, depth }) => row(folder.id, folder.name, depth + 1, folder.id))}
    </View>
  );
}

function Move({ host, folder }: { host: DialogHost; folder: Folder }) {
  const { theme } = host;
  const move = useRpc(folderMove);
  const refresh = useRefresh();
  const run = useMutation({
    mutationFn: (parentId: string | null) => move({ id: folder.id, parentId, beforeId: null }),
    onSuccess: async () => {
      await refresh();
      host.setState(null);
    },
  });
  return (
    <Modal title={`Move ${folder.name}`} open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        <Body theme={theme} muted>Nothing moves on disk. The folder starts inheriting the instructions of its new place.</Body>
        <ErrorText theme={theme}>{run.error ? message(run.error) : null}</ErrorText>
        <Destinations host={host} exclude={folder.id} pending={run.isPending} onPick={(parentId) => run.mutate(parentId)} />
      </Modal.Content>
    </Modal>
  );
}

function Adopt({ host, agentId, title }: { host: DialogHost; agentId: string; title: string }) {
  const { theme } = host;
  const adopt = useRpc(folderAdopt);
  const refresh = useRefresh();
  const [name, setName] = useState(title);
  const run = useMutation({
    mutationFn: (parentId: string | null) => adopt({ agentId, parentId, name: name.trim() }),
    onSuccess: async () => {
      await refresh();
      host.setState(null);
    },
  });
  return (
    <Modal title="Put this session in a folder" open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        <Body theme={theme} muted>The session keeps its whole conversation and nothing moves on disk. It becomes a folder in the tree that you can move and give instructions.</Body>
        <Input theme={theme} value={name} onChangeText={setName} placeholder="Folder name" />
        <Label theme={theme}>Put it under</Label>
        <ErrorText theme={theme}>{run.error ? message(run.error) : null}</ErrorText>
        <Destinations host={host} exclude={null} pending={run.isPending} onPick={(parentId) => run.mutate(parentId)} />
      </Modal.Content>
    </Modal>
  );
}

/** The only delete in Folders, and only for a quick chat that was never put in a folder. */
function DeleteQuick({ host, folder, title }: { host: DialogHost; folder: Folder; title: string }) {
  const { theme } = host;
  const queryClient = useQueryClient();
  const previewRpc = useRpc(quickDeletePreview);
  const deleteRpc = useRpc(quickDelete);
  const refresh = useRefresh();
  const toast = useToast();
  const preview = useQuery({ queryKey: ["paseo-folders", "delete-preview", folder.id], queryFn: () => previewRpc({ id: folder.id }), staleTime: 0 });
  const run = useMutation({
    mutationFn: async () => {
      // Noted before the delete: afterwards the chat's workspace is gone and Paseo has nothing to show for it.
      const onScreen = !!folder.workspaceId && readActive().workspaceId === folder.workspaceId;
      return { ...(await deleteRpc({ id: folder.id })), onScreen };
    },
    onSuccess: async (result) => {
      // Gone from Recents at once, before the list is fetched again.
      const gone = new Set([folder.agentId, ...folder.earlier.map((entry) => entry.agentId)].filter(Boolean));
      queryClient.setQueryData<{ sessions: { agentId: string }[]; days: number }>(["paseo-folders", "recent"], (data) => (data ? { ...data, sessions: data.sessions.filter((session) => !gone.has(session.agentId)) } : data));
      void host.refreshLists();
      if (result.onScreen) {
        const next = (host.index.children.get(null) ?? []).find((entry) => entry.workspaceId && !entry.archivedAt);
        if (next) host.openFolder(next.id);
      }
      await refresh();
      host.setState(null);
      if (result.leftovers.length) toast.show(`Deleted, except: ${result.leftovers.join("; ")}.`, { durationMs: 8000 });
      else toast.show("Quick chat deleted");
    },
  });
  const info = preview.data;
  return (
    <Modal title="Delete this quick chat?" open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        <Body theme={theme}>“{title}” will be gone for good. This cannot be undone.</Body>
        {info ? (
          <View style={{ gap: 6 }}>
            <Body theme={theme} muted>• The conversation, from Paseo{info.ownCopyKept ? "" : " and from the agent's own history"}.</Body>
            <Body theme={theme} muted>
              • Its directory{info.files === 0 ? ", which has no files in it." : info.files === 1 ? `, with the 1 file in it: ${info.sample[0]}.` : `, with the ${info.files} files in it: ${info.sample.join(", ")}${info.files > info.sample.length ? ", …" : ""}.`}
            </Body>
            {info.ownCopyKept ? <Body theme={theme} muted>• Not removed: the copy of the conversation that {info.ownCopyKept} keeps in its own history. Folders cannot delete that one.</Body> : null}
            {info.working ? <ErrorText theme={theme}>The agent is still working in this chat. Deleting stops it.</ErrorText> : null}
          </View>
        ) : (
          <Body theme={theme} muted>{preview.error ? message(preview.error) : "Checking what it holds…"}</Body>
        )}
        <ErrorText theme={theme}>{run.error ? message(run.error) : null}</ErrorText>
        <Row>
          <Button theme={theme} kind="danger" icon="Trash2" title={run.isPending ? "Deleting…" : "Delete for good"} disabled={!info || run.isPending} onPress={() => run.mutate()} />
          <Button theme={theme} title="Cancel" onPress={() => host.setState(null)} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

// ---- Codex context length --------------------------------------------------------------------

function tokensLabel(tokens: number): string {
  return `${Math.round(tokens / 1000)}K`;
}

const PRESETS = [400_000, 500_000, 600_000, 750_000];

function ContextLength({ host, folder, title }: { host: DialogHost; folder: Folder; title: string }) {
  const { theme } = host;
  const getRpc = useRpc(contextGet);
  const setRpc = useRpc(contextSet);
  const toast = useToast();
  const info = useQuery({ queryKey: ["paseo-folders", "context", folder.id], queryFn: () => getRpc({ folderId: folder.id }), staleTime: 0 });
  const data = info.data;
  const limits = data?.window ?? null;
  const choices = useMemo(() => {
    if (!limits) return [];
    const list = PRESETS.filter((tokens) => tokens > limits.standard && tokens < limits.max);
    if (limits.max > limits.standard) list.push(limits.max);
    return list;
  }, [limits]);
  // "default", a preset's token count as text, or "custom".
  const [choice, setChoice] = useState<string | null>(null);
  const [custom, setCustom] = useState("");
  useEffect(() => {
    if (!data || choice !== null) return;
    if (data.tokens === null) setChoice("default");
    else if (choices.includes(data.tokens)) setChoice(String(data.tokens));
    else {
      setChoice("custom");
      setCustom(String(Math.round(data.tokens / 1000)));
    }
  }, [data, choices, choice]);

  const tokens: number | null | undefined =
    choice === "default" ? null : choice === "custom" ? (/^\d+$/.test(custom.trim()) ? Number(custom.trim()) * 1000 : undefined) : choice ? Number(choice) : undefined;
  const tooBig = tokens != null && !!limits && tokens > limits.max;
  const tooSmall = tokens != null && tokens < 16_000;
  const valid = tokens !== undefined && !tooBig && !tooSmall;
  const changed = valid && data ? tokens !== data.tokens : false;

  const run = useMutation({
    mutationFn: (restart: boolean) => setRpc({ folderId: folder.id, tokens: tokens ?? null, restart }),
    onSuccess: (result, restart) => {
      host.setState(null);
      toast.show(
        result.restarted
          ? "Saved. The session restarted with the new context length."
          : restart
            ? "Saved. The session is asleep, so it uses the new length as soon as it wakes up."
            : "Saved. It takes effect the next time the session starts.",
      );
    },
  });

  return (
    <Modal title={`Context length: “${title}”`} open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        {!data ? (
          <Body theme={theme} muted>{info.error ? message(info.error) : "Checking the session…"}</Body>
        ) : (
          <View style={{ gap: 10 }}>
            <Body theme={theme} muted>
              {data.model ? `${data.model}` : "This session"}
              {limits ? ` starts at ${tokensLabel(limits.standard)} tokens and can take up to ${tokensLabel(limits.max)}.` : ": Codex's model list does not say how far it goes."}
              {data.current ? ` It can use ${tokensLabel(data.current)} right now${limits && limits.usablePercent < 100 ? ` (Codex keeps ${100 - limits.usablePercent}% in reserve)` : ""}.` : ""}
            </Body>
            <View style={{ gap: 4 }}>
              <Radio theme={theme} selected={choice === "default"} onPress={() => setChoice("default")} title={limits ? `Codex's own (${tokensLabel(limits.standard)})` : "Codex's own"} />
              {choices.map((value) => (
                <Radio key={value} theme={theme} selected={choice === String(value)} onPress={() => setChoice(String(value))} title={value === limits?.max ? `${tokensLabel(value)} (the most it takes)` : tokensLabel(value)} />
              ))}
              <Radio theme={theme} selected={choice === "custom"} onPress={() => setChoice("custom")} title="Another size" />
              {choice === "custom" ? <Input theme={theme} value={custom} onChangeText={setCustom} placeholder="Thousands of tokens, e.g. 650" autoFocus /> : null}
            </View>
            <Body theme={theme} muted>
              Codex sums up older messages once a conversation fills 90% of the window. A bigger window keeps more of it word for word, but each message costs more and can be slower.
            </Body>
            {choice !== "default" ? (
              <Body theme={theme} muted>
                {`To set this, Folders marks this chat's own directory as trusted in Codex's settings, which is the only way Codex reads a size for one directory. Codex may ask for approval less often there.`}
              </Body>
            ) : null}
            {tooBig && limits ? <ErrorText theme={theme}>{`The most this model takes is ${tokensLabel(limits.max)}.`}</ErrorText> : null}
            {tooSmall ? <ErrorText theme={theme}>Choose at least 16K.</ErrorText> : null}
            {data.working ? <ErrorText theme={theme}>The agent is working right now. Restarting stops what it is doing.</ErrorText> : null}
          </View>
        )}
        <ErrorText theme={theme}>{run.error ? message(run.error) : null}</ErrorText>
        <Row wrap>
          <Button theme={theme} kind="primary" icon="RotateCw" title={run.isPending ? "Saving…" : "Save and restart session"} disabled={!changed || run.isPending || !folder.agentId} onPress={() => run.mutate(true)} />
          <Button theme={theme} title="Save for next start" disabled={!changed || run.isPending} onPress={() => run.mutate(false)} />
          <Button theme={theme} title="Cancel" onPress={() => host.setState(null)} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

// ---- folder settings -------------------------------------------------------------------------

function Settings({ host, folder }: { host: DialogHost; folder: Folder }) {
  const { theme, index, tree } = host;
  const c = theme.colors;
  const update = useRpc(folderUpdate);
  const preview = useRpc(folderPreview);
  const capture = useRpc(folderCaptureDefaults);
  const refresh = useRefresh();
  const toast = useToast();
  const [name, setName] = useState(folder.name);
  const [instructions, setInstructions] = useState(folder.instructions);
  const [own, setOwn] = useState<Defaults | null>(folder.defaults);
  const [choosing, setChoosing] = useState(!!folder.defaults);
  const dirty = name.trim() !== folder.name || instructions !== folder.instructions;
  const parent = folder.parentId ? index.byId.get(folder.parentId) ?? null : null;
  const inherited = parent ? resolveDefaults(index, parent.id) : { defaults: null, from: null };

  useEffect(() => {
    setOwn(folder.defaults);
  }, [folder.defaults]);

  const layers = useQuery({
    queryKey: ["paseo-folders", "preview", folder.id, tree.revision],
    queryFn: () => preview({ id: folder.id }),
  });

  const save = useMutation({
    mutationFn: (patch: { name?: string; instructions?: string; inheritParents?: boolean; includeShared?: boolean; defaults?: Defaults | null }) =>
      update({ id: folder.id, ...patch }),
    onSuccess: () => refresh(),
    onError: (error) => toast.error(message(error)),
  });
  const useCurrent = useMutation({
    mutationFn: () => capture({ id: folder.id }),
    onSuccess: () => refresh(),
    onError: (error) => toast.error(message(error)),
  });

  return (
    <Modal title={`${folder.name} settings`} open onOpenChange={(open) => (open ? undefined : host.setState(null))}>
      <Modal.Content>
        {folder.quick ? null : (
          <View style={{ gap: 6 }}>
            <Label theme={theme}>Name</Label>
            <Input theme={theme} value={name} onChangeText={setName} placeholder="Folder name" />
          </View>
        )}

        <View style={{ gap: 6 }}>
          <Label theme={theme}>{folder.adopted ? "Runs in (shared with other sessions)" : "Location (automatic, never changes)"}</Label>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy the folder's path"
            onPress={() => void copyText(folder.path).then(() => toast.show("Path copied"), () => undefined)}
            style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderColor: c.border }}
          >
            <Text selectable style={{ color: c.foregroundMuted, fontSize: 12, fontFamily: MONO }}>{folder.path}</Text>
          </Pressable>
        </View>

        <View style={{ gap: 6 }}>
          <Label theme={theme}>Instructions for this folder</Label>
          <Input theme={theme} value={instructions} onChangeText={setInstructions} placeholder="What should every session in this folder, and in the folders under it, know?" multiline minHeight={130} mono />
          <Row>
            <Button theme={theme} kind="primary" title={save.isPending ? "Saving…" : "Save"} disabled={!dirty || save.isPending} onPress={() => save.mutate({ name: name.trim() || folder.name, instructions })} />
            {dirty ? <Body theme={theme} muted>Unsaved changes</Body> : null}
          </Row>
        </View>

        <View style={{ gap: 10 }}>
          <Label theme={theme}>Also include</Label>
          <Check
            theme={theme}
            value={folder.inheritParents}
            disabled={!parent}
            onChange={(inheritParents) => save.mutate({ inheritParents })}
            title="Instructions from the folders above this one"
            hint={parent ? `${pathLabel(index, parent.id)}. Uncheck to start clean from here; subfolders then inherit from this folder only.` : "This is a top-level folder, so there are none."}
          />
          <Check
            theme={theme}
            value={folder.includeShared}
            onChange={(includeShared) => save.mutate({ includeShared })}
            title="Shared instructions"
            hint="The instructions every session gets. Uncheck for folders where they don't belong; that also applies to the folders under this one."
          />
        </View>

        <View style={{ gap: 8 }}>
          <Label theme={theme}>What a session here is told</Label>
          {layers.data ? (
            layers.data.layers.map((layer, at) => (
              <View key={`${layer.kind}-${at}`} style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderColor: c.border, opacity: layer.active ? 1 : 0.55, gap: 2 }}>
                <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "500", textDecorationLine: layer.active ? "none" : "line-through" }}>
                  {at + 1}. {layer.title}
                </Text>
                <Text numberOfLines={layer.active ? 3 : 2} style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
                  {layer.active ? layer.text : layer.reason}
                </Text>
              </View>
            ))
          ) : (
            <Body theme={theme} muted>{layers.error ? message(layers.error) : "Loading…"}</Body>
          )}
          <Body theme={theme} muted>A change reaches an idle session straight away. A session that is working picks it up the next time it reopens.</Body>
        </View>

        {folder.adopted ? null : (
          <View style={{ gap: 8 }}>
            <Label theme={theme}>New sessions in this folder start with</Label>
            <Radio theme={theme} selected={!choosing} onPress={() => {
              setChoosing(false);
              if (folder.defaults) save.mutate({ defaults: null });
            }} title={parent ? "Same as the folder above" : "Paseo's last-used agent"} hint={parent ? `${describeDefaults(inherited.defaults)}${inherited.from ? ` (set on ${inherited.from.name})` : ""}` : undefined} />
            <Radio theme={theme} selected={choosing} onPress={() => {
              setChoosing(true);
              if (!own) setOwn(inherited.defaults);
            }} title="Its own default" hint={folder.defaults ? describeDefaults(folder.defaults) : "Subfolders use it too, unless they set their own."} />
            {choosing ? (
              <View style={{ gap: 8 }}>
                <DefaultsEditor theme={theme} value={own} onChange={setOwn} />
                <Row wrap>
                  <Button theme={theme} kind="primary" title="Save default" disabled={!own || save.isPending} onPress={() => (own ? save.mutate({ defaults: own }) : undefined)} />
                  {folder.agentId ? <Button theme={theme} title={useCurrent.isPending ? "Copying…" : "Use this session's settings"} disabled={useCurrent.isPending} onPress={() => useCurrent.mutate()} /> : null}
                </Row>
                {folder.agentId ? <Body theme={theme} muted>"Use this session's settings" also copies options such as speed.</Body> : null}
              </View>
            ) : null}
          </View>
        )}

        {folder.earlier.length ? (
          <View style={{ gap: 6 }}>
            <Label theme={theme}>Earlier conversations</Label>
            {folder.earlier.map((entry) => (
              <Pressable
                key={entry.agentId}
                accessibilityRole="button"
                accessibilityLabel={`Open the earlier conversation ${entry.title ?? ""}`}
                onPress={() => {
                  host.setState(null);
                  host.openAgent(entry.agentId);
                }}
                style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderColor: c.border }}
              >
                <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 13 }}>{entry.title ?? "Conversation"}</Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Ended {entry.endedAt.slice(0, 10)}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

export function Dialogs(host: DialogHost) {
  const { state, index } = host;
  if (!state) return null;
  if (state.type === "new") return <NewFolder host={host} parentId={state.parentId} startAsFork={state.fork} source={state.source} />;
  if (state.type === "rename") return <Rename host={host} folderId={state.folderId} agentId={state.agentId} current={state.current} />;
  if (state.type === "adopt") return <Adopt host={host} agentId={state.agentId} title={state.title} />;
  const folder = index.byId.get(state.folderId);
  if (!folder) return null;
  if (state.type === "delete-quick") return <DeleteQuick host={host} folder={folder} title={state.title} />;
  if (state.type === "actions") return <Actions host={host} folder={folder} />;
  if (state.type === "settings") return <Settings host={host} folder={folder} />;
  if (state.type === "move") return <Move host={host} folder={folder} />;
  if (state.type === "context") return <ContextLength host={host} folder={folder} title={state.title} />;
  return <ConfirmArchive host={host} folder={folder} busy={state.busy} />;
}

