Folders replaces the sidebar list with a tree of folders. Each folder holds one conversation with one agent. You can nest folders as deep as you like, and you do not choose a location on disk for each one: everything is created inside one root folder.

## How it works

A new subfolder starts in one of two ways:

- Start fresh gives it an empty conversation.
- Fork gives it a copy of the conversation in the folder above. The fork can run on a different agent or model.

Each folder can carry instructions. A session gets the instructions of its own folder and of every folder above it. Checkboxes leave out the folders above, or the shared instructions. The folder's settings show exactly what a session there is told.

A folder can also set the agent, model, thinking level and mode for its new conversation. Subfolders use the same unless they set their own.

Renaming or moving a folder changes the tree and the instructions it inherits. The folder's directory stays where it is, so conversations keep working. Archive hides a folder and everything under it. Start over archives a folder's conversation and leaves the folder ready for a new one.

## Setup

Select Folders in Settings, Sidebar, or run Show or hide Folders in the sidebar from the Command Center. Before you make the first folder, check the root folder in the plugin's settings. The default is `~/Paseo` on the computer that runs the daemon.

## Finding things

- The search box finds folders by name, and conversations by what was said in them, archived ones included. Put a phrase in quotes to find it exactly.
- The inbox button lists the conversations that need you: waiting for an answer, stopped on an error, or finished and not yet read.
- The clock button lists every conversation that changed in the last seven days.
- The pin button lists what you pinned. Drag to put pins in your own order.
- A closed folder shows a dot and a count for what the folders inside it are doing.

Right-click a row, or press and hold on a phone, for its menu.

## Quick chats

Quick chat, at the top of the sidebar, starts a conversation that is in no folder. It is listed under Unfiled, takes its name from your first message, and can be put in a folder later. It starts with the agent you used last, or with one you choose in settings. The arrow beside it picks a different agent for one chat.

An unfiled quick chat can be deleted for good. That removes its session, its directory and, for Claude, Codex and Pi, the agent's own copy of the conversation. Folders asks first and says what will go. Folders in the tree are archived, never deleted.

Sessions that existed before, or were started outside the tree, are also under Unfiled. You can put them in a folder without moving them.

## Shared instructions

Shared instructions go to every session on the daemon, in a folder or not. They are off by default. You can write them in the plugin's settings, or copy them from the instruction file of Claude Code, Codex or OpenCode. If you copy them, empty the original file before you turn this on, or the agent gets the text twice.

## Context length for Codex

Codex starts some models with a smaller context window than they can take. A Codex folder or quick chat has Context length in its menu, where you choose a size. A bigger window costs more per message.

Paseo does not let a plugin set this on a session, so Folders writes it to `.codex/config.toml` in the folder's directory. Codex reads that file only in a directory you trust, so Folders also marks the directory as trusted in Codex's own `config.toml`, inside a marked block, and keeps a copy of the previous file. Trusting a directory can also mean fewer approval prompts there. Both entries are removed when you go back to Codex's own size or delete the quick chat. Folders does not touch Codex's files unless you use this.

## Data

- The tree is stored in `.paseo-folders` inside the root folder. Pins are part of it, so every device shows the same ones.
- Each folder's directory holds links to its subfolders and a short generated note that tells the agent where it is.
- Folder and shared instructions are added to sessions, so they go to the provider of the agent that runs there. A fork sends the copied conversation to the provider of the agent you choose.
- Search reads messages from Paseo and keeps them in memory only.
- The plugin itself contacts no other service and has no telemetry.

## For other plugins and scripts

- The `quick.create` request starts a quick chat with a model, settings, a name and a first message.
- A session with the metadata `folders.quick: true`, in a directory and workspace of its own under the root, is kept as a quick chat.
- The root folder is published in `plugin-data/paseo-folders/root.json` in the Paseo home directory.

The Assistant plugin uses the last two. It is optional.

## Limits

- One conversation per folder at a time. Earlier ones stay available from the folder's menu.
- Changing the root folder opens a different tree. Nothing is moved.
- Folders that share a directory with other sessions cannot have a context length of their own.
- Tested on macOS with Claude and Codex. Windows and Linux have code paths of their own but have not been tested.
